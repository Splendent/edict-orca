import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { bindRun, measure, report } from './performance.mjs';
import { ROLES, TAIZI_DUTY, workerSpec } from './roles.mjs';
import { defaults, validateConfig, resolveSettings } from './config.mjs';
import { configure } from './configure.mjs';
import { dispatchArgs, taskArgs, continueArgs, orcaCommand, runOrca, printResult } from './orca.mjs';
import { ROOT, home, atomicJSON, activate, bindCodexThread, context, deactivate, readSession, requireActive, sessionId, writeSession, recordDispatch, recordTask, recordContinuation, taskBinding, saveDispatchReceipt } from './session.mjs';
import { updateInstallation } from './update.mjs';
import { Workflow, pendingRework, unusedGrants, handoffFrozen, coordinatorEpoch, assertWorkflowOwner, setWorkflowEnabled, workflowStatus, workflowBoard, capacityLimits, setExecutorLimit } from './workflow.mjs';
import { renderBoard, briefOf, checkText } from './board.mjs';
import { runRelay } from './relay.mjs';
import { reviewUrl } from './review-server.mjs';
import { quietCodexStartup } from './agent-config.mjs';
import { relayBlocks, relayStatus, startRelay, codeStamp, respawnRelay } from './relay-heartbeat.mjs';

// The owner's commands start the relay when no relay process runs for the Run; a member's command never does,
// since only the owner may run it. Failures never block the command itself.
function autoRelay(workflow, runId, session) {
  try {
    const run = workflow.run(runId), epoch = coordinatorEpoch(run);
    if (relayBlocks(relayStatus(runId), session, epoch)) return null;
    if (run.archived || !workflow.runtime.identity(runId).owner) return null;
    return startRelay(runId, session, { epoch });
  } catch (error) { return { started: false, error: error.message }; }
}

// Edict workers run unattended, so a Codex launch must not stop on the update menu.
function quietAgents(config) {
  const agents = [...Object.values(config?.roles || {}), ...Object.values(config?.positionOverrides || {}).flatMap(x => Object.values(x))].map(x => x?.agent);
  if (!agents.includes('codex')) return null;
  try { return quietCodexStartup(); } catch (error) { return { changed: false, error: error.message }; }
}
export { ROOT, defaults, validateConfig, dispatchArgs, orcaCommand };
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const HELP = `Edict：手動啟用目前對話的三省六部團隊協作（新版 v2 資料）
  edict perf [--run <RunID> [--work <ID>]]  查看效能摘要，指定 Run 時附工作耗時、等待原因與事件時間表

對話命令：init、status、board、config、off、update、help。Codex 使用 $edict；Claude／Cursor 使用 /edict。
init 先完成代理與模型選擇；Cursor 協調者須確認原生模式。安裝不啟用對話。

設定與查詢：
  edict init --yes --session <ID> --agent <claude|codex|cursor> [--model <ID>] [--project <專案路徑>]
  edict init --yes --session <ID> --project <專案路徑>  沿用已選代理與模型
  edict status|context|off --session <ID>
  edict board --session <ID> [--run <RunID>] [--all] [--page <待答頁碼，每頁 3 題>]
    （文字表格：太子目前等待或待處理的事項、各部官員的任務與狀態、工作項目狀態；只讀已保存的狀態，不呼叫 Orca。
     官員的狀態與最後觀測取自最後一次 sync（relay 只在有成員結束時更新）；--all 連同已結束或已停用的成員一併列出）
  edict config set <角色> --position head|executor --agent <代理> [--model <ID>] --session <ID>
  edict config set <角色> --position head|executor --inherit --session <ID>
  edict doctor --session <ID>
  edict update [--session <ID>]
  edict --version

原協調者建立 Run 及三省空頭領：
  edict run open --objective <目標> --session <ID>
  edict run open --objective <目標> --carry <舊RunID> --session <ID>
    （建立新 Run 並搬入舊 Run 所有未結案工作項目：需求、驗收、方案原樣保留，舊 Run 已核可的方案連同核可一起搬；
     已交付未結案的成果不搬，須重新驗收。仍有在途執行代理或未送達訊息的項目留在舊 Run、不再派新工作，
     結束後由 relay 自動搬移；排隊中的委派取消，到新 Run 重新派）
  edict run carry --run <舊RunID> --session <ID>     立即搬移舊 Run 中在途工作已結束的項目
  edict run objective --run <RunID> --objective <新目標> --user-quote <使用者原話> --session <ID>
    （僅原協調者；修改 Edict 記錄的 Run 目標並記入 history。Orca 原生 Run 保留建立時的目標）
  edict team ensure <zhongshu|menxia|shangshu|hanlin> --run <RunID> --spec-file <JSON|-> --session <ID>
  edict team ensure hanlin --new --run <RunID> --spec-file <JSON|-> --session <ID>   （另開一位翰林學士處理不相關的事，同時最多 4 位）

頭領與執行代理的工作操作：
  edict work check --run <RunID> [--work <W-ID>] [--spec-file <JSON|->] [--page <頁碼>] --session <ID>
  edict work add --run <RunID> --spec-file <JSON|-> --session <ID>
  edict work amend --run <RunID> --work <W-ID> --spec-file <JSON|-> --session <ID>
    （僅原協調者；JSON 為 {generation, resources?, reads?, extraReads?, acceptance?, userQuote?, reason}：resources 整份取代，
     reads／extraReads 只能擴大，writes 不能修訂。刪改驗收條件須附使用者原話，另行授權綁定的條件不能改。新條件或資源與原案不符時須重新審核）
  edict work plan --run <RunID> --work <W-ID> --spec-file <JSON|-> --session <ID>
  edict work show --run <RunID> [--work <W-ID>] [--full | --page <頁碼>] --session <ID>
    （--work 顯示單項工作、相關決定與交付目錄統計。超過 50 檔用 --work 搭配 --page 逐頁核對同一 digest，--full 查看原始紀錄）
  edict team ensure <角色> --run <RunID> --work <W-ID> --spec-file <JSON|-> --session <ID>
  edict delegate <角色> --run <RunID> --work <W-ID> --spec-file <JSON|-> --session <ID>
  edict delegate hanlin --run <RunID> --spec-file <JSON|-> --session <ID>   （翰林學士派待詔，不帶工作項目；writes 最多 3 個檔案）
  edict claim --run <RunID> --writes <檔案,...> --session <ID>   （翰林學士登記本輪自己要改的檔案，最多 3 個）
  edict work result --run <RunID> --operation <ID> --spec-file <JSON|-> --session <ID>
  edict review record --run <RunID> --work <W-ID> --spec-file <JSON|-> --session <ID>
  edict team send <成員ID> --run <RunID> --work <W-ID> --spec-file <JSON|-> --session <ID>
  edict team forward <交接ID> --run <RunID> --session <ID>
  edict team dismiss <交接ID> --run <RunID> --note <原因> --session <ID>
    （僅太子；把無法再轉送的 owner-required 訊息結案並記錄原因，不送出任何內容；之後 relay 與太監不再列出它。
     對執行代理的續辦訊息不能結案，因為送出時已清空該工作項目的成果）
  edict relay --run <RunID> --session <ID> [--once] [--interval <秒，預設30>] [--log <JSONL檔>] [--remind-interval <分鐘，預設30；0 停用>]
    （僅原對話 owner；每輪先 settle 原生已結束的操作，再原樣轉送 owner-required（每則自動嘗試一次，失敗交人工處理），
     再檢查卡住的派工（符合本 Dispatch 派工提示的 draft 自動送一個 CR；無法自動解除的每項發一次提醒到太子收件匣），最後由太監依間隔送提醒給太子；Orca 暫時無法連線時記錄本輪錯誤並於下一輪繼續；Ctrl+C 結束）
  edict remind add --run <RunID> --text <內容> --session <ID>      新增太監的額外提醒（僅太子）
  edict remind remove --run <RunID> --id <提醒ID> --session <ID>   移除額外提醒
  edict remind rest --run <RunID> --session <ID>                   使用者離開：太監不寄信（僅太子）
  edict remind back --run <RunID> --session <ID>                   使用者回來：恢復太監提醒
  edict remind ask --run <RunID> --text <單行問題> --spec-file <JSON檔> [--file <方案檔>] [--blocks <W-ID,...>] --session <ID>
    spec.brief = {"background":"背景","proposal":"當前內容與影響"}，只有真正比較方案時才加 options（每項 label、effect）
    kind 可用 clarification、discussion、report、proposal、question、artifact、authorization。授權另附 execution={title,requirement,writes,acceptance}。
  edict remind reply --run <RunID> --id Q1 --text <答覆> [--spec-file <JSON檔>] --session <ID>
  edict remind withdraw --run <RunID> --id Q1 --reason <原因> --session <ID>  撤回待答題目或未使用授權，保留工作，不代答
  edict remind web --run <RunID> --session <ID>                    取得本機審查連結（限本人）
    登記等待使用者回答的問題，每次登記一題，看板每頁 3 題，可指定任一待答題號作答；--blocks 列出等這個回答的工作項目，太監不催這些項目（僅太子）
  edict remind answer --run <RunID> --user-quote "A1: 答案" --session <ID>        傳入完整原話，每則回答一題，內容可換行（此例為 Q1）
  edict remind reopen --run <RunID> --session <ID>                             撤回本組最後一筆回答：問題回到第一位、保留編號
  edict remind log --run <RunID> [--limit <筆數，預設10>] --session <ID>            列出太監最近的檢查結果（含沒寄信的檢查）
  edict remind requests --run <RunID> --session <ID> [--page N | --id R編號]  待太子核對的輸入，每頁 10 則
  edict remind link --run <RunID> --session <ID> --id R編號 --links W-001,Q1  部分處理，保留原訊息
  edict remind resolve --run <RunID> --session <ID> --id R編號 --reason <處理結果> [--links W-001,Q1] [--spec-file <逐項 coverage、keep、supersede JSON>]
  edict remind list --run <RunID> --session <ID>                   列出額外提醒、離開狀態、待答問題與上次寄信紀錄
  edict remind show --run <RunID> --session <ID>                   預覽太監提醒內容（不送出）
    （太監每個間隔檢查一次，只在有事卡住時寄信：等待太子處理的事在上次檢查時就已存在且沒人在處理，
     或仍有未完成項目卻沒有任何工作在跑、狀態也沒變化；同一批卡住的事只寄一次。
     內容：Run 目標與各工作項目狀態、待處理事項、卡住的事與時間，以及 remind add 的額外提醒）
  edict stalls --run <RunID> --session <ID> [--unstick]
    （僅原對話 owner；列出在途 Dispatch 終端的 draft（派工提示停在輸入框未送出）、update-prompt（Update available）、
     hooks-review、approval、menu-prompt、native-failed（Orca 已判定失敗）與 idle；
     --unstick 只對 liveness=live 且沒有提示的 draft 送出一個 CR，不重送提示內容；其他發現只回報）
  edict team replace <成員ID> --run <RunID> --spec-file <JSON|-> --session <ID>
    （僅直接上級；原成員須已結束。新成員沿用原職務與範圍，使用目前角色設定，例如 config set 換代理後）
  edict team swap <成員ID|角色>[,...] | --heads --run <RunID> [--agent A] [--model M] [--effort E] [--now | --force | --cancel] --session <ID>
    （僅原對話；先存設定，頭領結束後由 relay 換手；執行代理完成委派後即改用新設定，--force 才停止並換手）
  edict limits [--executors N] --session <ID>                             查看或設定本機同時工作的執行者上限（預設 6）
  edict queue start|cancel <佇列ID> --run <RunID> --session <ID>          啟動或取消已排隊的委派
  edict queue list --run <RunID> [--all] --session <ID>                   列出排隊中與已保留名額的委派
  edict revive --run <RunID> --session <ID>
    （僅原對話 owner；Orca 重啟等原因使成員的回合沒有完成就結束時使用。先 sync，再叫回這些成員（頭領優先），
     由原成員核對進度後繼續；叫回失敗的成員改由新成員接手。已叫回或已替換的成員會跳過，可重複執行）
  edict control pause|resume|cancel|restart --run <RunID> [--work <W-ID>] --session <ID>
  edict sync --run <RunID> --session <ID>
  edict recover --run <RunID> --operation <ID> --session <ID>
    （結果未知的訊息傳送會核對 Orca 收件紀錄：找到唯一相符訊息即記為送達；Orca 重啟或交棒後同一請求 ID 無法重送）
  edict recover --run <RunID> --operation <ID> --resolve delivered --message <Orca訊息ID> --session <ID>
  edict recover --run <RunID> --operation <ID> --resolve not-delivered --reason <依據> --session <ID>
    （僅原呼叫者；not-delivered 要求收件紀錄完整且沒有相符訊息，解除占用並讓原訊息改回待轉送）

太子交棒（目前協調者 → 另一個對話）：
  edict handoff export --run <RunID> [--note <交接說明>] [--fresh-run] --session <ID>   產生一次性交棒檔
    （--fresh-run：接手對話接手後建立新 Run，搬入未結案工作，同 run open --carry）
  edict handoff export --run <RunID> --to <代理> [--model M] [--effort E] --session <ID>   產生交棒檔並在 Orca 開啟接手對話
  edict handoff accept --file <交棒檔>                                    在接手對話執行 Orca run-use 並核對
  edict handoff cancel --run <RunID> --session <ID>                       撤回尚未接手的交棒

需求、方案與委派可用 extraReads: [{root: <既有目錄絕對路徑>, reads: [<相對該目錄的路徑>]}] 讀取其他工作樹；寫入只限單一工作樹。
commit、merge 等寫入 git 中繼資料的操作宣告資源 git:<git rev-parse --git-common-dir 的絕對路徑>，同一 repo 互斥。
業務 JSON 必須引用 generation。核可、成果驗收與門下結案分別記錄。
角色與 --member 不是憑證：權限由原生 Run／Dispatch 與團隊綁定確認。
控制關閉新准入；在途操作須核對，取消受理不等於所有程序已停止。
原生三層結構需要 Orca Settings → Orchestration → Nested worker depth 至少 3；不自行改全域設定。
此版本不轉換舊資料，請使用新的對話狀態；不會清除既有資料。
`;

// A whole-run inspection is an index. Keep historical payloads behind explicit --full.
function runIndex(view) {
  if (JSON.stringify(view).length <= 8192) return view;
  const {id, enabled, paused, cancelled, items, stops, restored, presentations, relay} = view;
  return {id, enabled, paused, cancelled, stops, restored, relay, resting:view.resting,
    presentationCount:presentations?.length,
    detail:'work show --work <W-ID> 查看單一工作。完整紀錄用 work show --full。',
    items:items.map(({id,title,status,generation,revision})=>({id,title,status,generation,revision}))};
}
// Internal file-conflict ranges can include the entire project for one active dispatch.
function withoutGeometry(key, value) {
  return (key === 'physicalReads' || key === 'physicalWrites') && Array.isArray(value?.ranges) ? undefined : value;
}
function print(value, full = false) { console.log(JSON.stringify(value, full ? null : withoutGeometry, 2)); }
function settings(config, role, options) {
  if (!ROLES[role]) throw new Error(`未知角色：${role}`);
  if (options.model !== undefined && options['clear-model']) throw new Error('--model 不能與 --clear-model 同用');
  if (options.effort !== undefined && options['clear-effort']) throw new Error('--effort 不能與 --clear-effort 同用');
  if (!['agent', 'model', 'effort', 'clear-model', 'clear-effort', 'inherit'].some(k => options[k] !== undefined)) throw new Error('請指定要修改的代理、模型或推理強度');
  if (options.position && !['head', 'executor'].includes(options.position)) throw new Error('position 必須為 head 或 executor');
  if (options.inherit) {
    if (!options.position || ['agent', 'model', 'effort', 'clear-model', 'clear-effort'].some(k => options[k] !== undefined)) throw new Error('--inherit 必須單獨搭配 --position');
    if (config.positionOverrides?.[role]) delete config.positionOverrides[role][options.position];
    return validateConfig(config);
  }
  const item = options.position ? resolveSettings(config, role, options.position) : config.roles[role];
  if (options.agent !== undefined && options.agent !== item.agent) Object.assign(item, { agent: options.agent, model: null, effort: null });
  if (options.model !== undefined) { if (options.model !== item.model) item.effort = null; item.model = options.model; }
  if (options['clear-model']) Object.assign(item, { model: null, effort: null });
  if (options.effort !== undefined) item.effort = options.effort;
  if (options['clear-effort']) item.effort = null;
  if (options.position) {
    config.positionOverrides ??= {};
    config.positionOverrides[role] ??= {};
    config.positionOverrides[role][options.position] = item;
  }
  return validateConfig(config);
}
// The Orca commands and flags src/native.mjs calls (nativeArgs adds --json, and --full for orchestration).
export const DOCTOR_INTERFACES = [
  ['worker-start', '--run', '--spec-file', '--worktree', '--agent', '--task-title', '--model', '--effort', '--retry-request'],
  ['send', '--run', '--to', '--subject', '--type', '--body', '--interrupt', '--retry-request'],
  ['run-create', '--objective', '--retry-request'],
  ['run-use', '--id', '--retry-request'],
  ['run-show', '--id'],
  ['run-current'],
  ['check', '--peek'],
  ['worker-list', '--run'],
  ['task-list', '--run'],
  ['worker-show', '--dispatch'],
  ['worker-stop', '--dispatch', '--retry-request'],
  ['inbox', '--run', '--terminal', '--limit'],
  ['request-show', '--request'],
].map(([command, ...flags]) => ({ args: ['orchestration', command], flags: [...flags, '--json', '--full'] }))
  .concat({ args: ['worktree', 'show'], flags: ['--worktree', '--json'] }, { args: ['agent', 'launch'], flags: ['--agent', '--worktree', '--model', '--effort', '--prompt', '--json'] });
async function doctor(id) {
  const state = readSession(id);
  console.log(`${PACKAGE.name} ${PACKAGE.version}；對話：${id}；Edict：${state?.active ? '已啟用' : '未啟用'}`);
  const command = orcaCommand();
  const interfaces = DOCTOR_INTERFACES;
  for (const item of interfaces) {
    const help = runOrca(command, [...item.args, '--help']);
    if (help.status !== 0) return printResult(help);
    const supported = new Set(help.stdout.match(/--[a-z][a-z0-9-]*/g) ?? []);
    for (const flag of item.flags) {
      if (!supported.has(flag)) throw new Error(`目前 Orca 的 ${item.args.join(' ')} 不支援 ${flag}`);
    }
  }
  const status = runOrca(command, ['status', '--json']);
  if (status.status !== 0) return printResult(status);
  const data = JSON.parse(status.stdout);
  if (data.ok !== true || data.result?.runtime?.reachable !== true || data.result.runtime.state !== 'ready') throw new Error('Orca 執行環境尚未就緒');
  console.log('成功：Orca 可連線，Edict 使用的派工、訊息、狀態查詢與停止介面齊備。模型與帳號仍須實際派工驗證。');
  return 0;
}

export async function main(argv) {
  const { values: options, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, yes: { type: 'boolean' }, session: { type: 'string' }, project: { type: 'string' },
    version: { type: 'boolean', short: 'V' },
    coordinator: { type: 'string' }, 'mode-confirmed': { type: 'boolean' },
    agent: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
    'clear-model': { type: 'boolean' }, 'clear-effort': { type: 'boolean' }, 'import-config': { type: 'string' },
    'spec-file': { type: 'string' }, 'dry-run': { type: 'boolean' }, new: { type: 'boolean' }, blocks: { type: 'string' }, run: { type: 'string' },
    task: { type: 'string' }, deps: { type: 'string' }, parent: { type: 'string' },
    'plan-file': { type: 'string' }, concurrency: { type: 'string' },
    worktree: { type: 'string' }, repo: { type: 'string' }, name: { type: 'string' },
    'base-branch': { type: 'string' }, title: { type: 'string' },
    work: { type: 'string' }, operation: { type: 'string' }, position: { type: 'string' }, inherit: { type: 'boolean' }, objective: { type: 'string' }, 'user-quote': { type: 'string' }, carry: { type: 'string' }, 'fresh-run': { type: 'boolean' },
    file: { type: 'string' }, note: { type: 'string' }, links: { type: 'string' },
    resolve: { type: 'string' }, message: { type: 'string' }, reason: { type: 'string' },
    once: { type: 'boolean' }, interval: { type: 'string' }, log: { type: 'string' }, unstick: { type: 'boolean' },
    'remind-interval': { type: 'string' }, text: { type: 'string' }, id: { type: 'string' }, all: { type: 'boolean' }, brief: { type: 'boolean' }, page: { type: 'string' }, full: { type: 'boolean' },
    limit: { type: 'string' }, writes: { type: 'string' }, now: { type: 'boolean' }, heads: { type: 'boolean' }, force: { type: 'boolean' }, cancel: { type: 'boolean' }, to: { type: 'string' }, executors: { type: 'string' },
  } });
  const [command, sub, role] = positionals;
  if (options.version) {
    if (positionals.length || Object.keys(options).some(key => key !== 'version')) throw new Error('--version 必須單獨使用');
    console.log(`${PACKAGE.name} ${PACKAGE.version}`);
    return 0;
  }
  if (options.help || !command || command === 'help') { console.log(HELP); return 0; }
  const allowed = {
    perf: ['run', 'work'],
    init: ['yes', 'session', 'project', 'agent', 'model', 'effort', 'import-config', 'coordinator', 'mode-confirmed'],
    config: ['session', 'agent', 'model', 'effort', 'clear-model', 'clear-effort', 'position', 'inherit'],
    roles: [], status: ['session'], board: ['session', 'run', 'all', 'brief', 'page'], context: ['session'], off: ['session'], doctor: ['session'],
    dispatch: ['session', 'spec-file', 'task', 'dry-run', 'run', 'worktree', 'repo', 'name', 'base-branch', 'title'],
    'task-create': ['session','spec-file','run','deps','parent','title','dry-run'],
    continue: ['session','spec-file','title','dry-run'],
    'dispatch-ready': ['session','plan-file','concurrency','dry-run'],
    update: ['session'],
    run: ['session', 'objective', 'run', 'user-quote', 'carry'],
    work: ['session', 'run', 'work', 'spec-file', 'operation', 'full', 'page'],
    team: ['session', 'run', 'work', 'spec-file', 'note', 'heads', 'agent', 'model', 'effort', 'clear-model', 'clear-effort', 'now', 'force', 'cancel'],
    delegate: ['session', 'run', 'work', 'spec-file'],
    claim: ['session', 'run', 'writes'],
    review: ['session', 'run', 'work', 'spec-file'],
    control: ['session', 'run', 'work'],
    sync: ['session', 'run'],
    revive: ['session', 'run'],
    recover: ['session', 'run', 'operation', 'resolve', 'message', 'reason'],
    handoff: ['session', 'run', 'file', 'note', 'to', 'model', 'effort', 'fresh-run'],
    limits: ['session', 'executors'],
    queue: ['session', 'run', 'all'],
    relay: ['session', 'run', 'once', 'interval', 'log', 'unstick', 'remind-interval'],
    remind: ['session', 'run', 'spec-file', 'text', 'id', 'file', 'user-quote', 'limit', 'blocks', 'page', 'links', 'reason'],
    stalls: ['session', 'run', 'unstick'],
  };
  if (!allowed[command]) throw new Error(`未知命令：${command}；執行 edict help`);
  for (const key of Object.keys(options)) if (!allowed[command].includes(key)) throw new Error(`${command} 不接受 --${key}`);
  if (positionals.length > (['config', 'team', 'queue'].includes(command) ? 3 : ['dispatch','task-create','continue','run','work','review','control','delegate','handoff','remind'].includes(command) ? 2 : 1)) throw new Error('多餘的命令參數');
  if (command === 'perf') {
    if (options.run !== undefined && !options.run.trim()) throw new Error('請指定有效的 RunID');
    if (options.work !== undefined && (!options.run || !options.work.trim())) throw new Error('查詢特定工作須指定 --run 與 --work');
    print(report(home(), options.run, options.work)); return 0;
  }
  const execute = () => executeCommand(options, command, sub, role);
  if (!Object.hasOwn(allowed, command) || !allowed[command].includes('run') || ['dispatch', 'task-create'].includes(command)) return execute();
  const known = ['open', 'carry', 'objective', 'show', 'add', 'plan', 'amend', 'result', 'send', 'forward', 'dismiss',
    'swap', 'replace', 'ensure', 'list', 'cancel', 'start', 'record', 'pause', 'resume', 'restart', 'export', 'accept',
    'remove', 'rest', 'back', 'ask', 'answer', 'reopen', 'log', 'receive', 'requests', 'link', 'resolve'];
  return measure(home(), known.includes(sub) ? command + ' ' + sub : command, options, execute);
}

async function executeCommand(options, command, sub, role) {
  const prompt = process.env.EDICT_INCOMING_TEXT;
  delete process.env.EDICT_INCOMING_TEXT;
  if (command === 'roles') { for (const [key, info] of Object.entries(ROLES)) console.log(`${key}\t${info.name}\t${info.duty}`); return 0; }
  if (command === 'update') {
    const supplied = options.session || process.env.EDICT_SESSION_ID || (process.env.CODEX_THREAD_ID ? `codex:${process.env.CODEX_THREAD_ID}` : null);
    const id = supplied ? sessionId(supplied) : null;
    // Validate an explicit conversation before changing installed files; never activate it.
    if (id) readSession(id);
    const result = await updateInstallation(ROOT);
    const state = id ? readSession(id) : null;
    print({ ...result, session: id, active: state?.active ?? false, runId: state?.runId ?? null,
      note: '本機安裝已核對；目前對話尚須完成 reload.files 的重讀。其他對話不會自動啟用；既有代理與工作樹不移動。' });
    return 0;
  }
  if (command === 'handoff' && sub === 'accept') {
    if (!options.file || options.run || options.note) throw new Error('用法：handoff accept --file <交棒檔> [--session <ID>]');
    const packet = JSON.parse(fs.readFileSync(options.file, 'utf8'));
    const target = sessionId(packet?.session);
    if (options.session && options.session !== target) throw new Error('--session 與交棒檔的 Edict 對話身分不同；不改用其他身分');
    if (path.resolve(home()) !== packet.edictHome) throw new Error(`交棒檔屬於 EDICT_HOME=${packet.edictHome}；請以同一 EDICT_HOME 執行，不另建狀態`);
    const workflow = new Workflow(target);
    const result = workflow.handoffAccept(packet);
    bindCodexThread(target);
    bindRun(result.runId);
    // A fresh-Run handoff leaves the old Run with this conversation until its held items have moved.
    const previousRelay = result.previousRunId ? autoRelay(workflow, result.previousRunId, target) : undefined;
    print({ ...result, relay: autoRelay(workflow, result.runId, target), ...(previousRelay !== undefined ? { previousRelay } : {}), roleCard: TAIZI_DUTY,
      next: [`此對話之後每次 CLI 都帶 --session ${target}，並沿用 EDICT_HOME=${packet.edictHome}`,
        `先讀 context 與 active.md，再 sync --run ${result.runId} 核對原生狀態`,
        `以 orca orchestration inbox --terminal run:${result.runId} --limit 50 查看交棒前已處理的郵件`,
        '逐項處理 pending.ownerRequired（team forward）與 pending.unknown（由原發起者 recover）；不重送',
        `接手時已在背景啟動此對話的 relay（見 relay 欄位）；原對話的 relay 在下一輪發現不再是 owner 後自行結束`] });
    return 0;
  }
  const id = sessionId(options.session || (command === 'init' && !process.env.EDICT_SESSION_ID && !process.env.CODEX_THREAD_ID ? `conversation:${randomUUID()}` : undefined));
  if (command === 'context') { const text = context(id); if (text) console.log(text); return 0; }
  if (command === 'status') { const state=readSession(id); print(state ? {...state, workflows:workflowStatus(id)} : { session: id, active: false }); return 0; }
  const page = Number(options.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('--page 請指定正整數');
  if (command === 'board' && options.brief) {
    // The current Run in one line for a status bar; an inactive conversation gets none.
    const state = readSession(id);
    const runs = state?.active && (options.run || state.runId) ? workflowBoard(id, options.run || state.runId, { brief: true }) : [];
    // owner: whether this terminal is the root's, so a status box can stay out of the heads' conversations.
    const owns = runId => { try { return new Workflow(id).runtime.ownsRun(runId); } catch { return false; } };
    print(runs.map(run => {
      const brief = briefOf(run, Date.now(), page), owner = owns(run.runId);
      const url = owner && brief.questionLines.length && reviewUrl(run.runId, id);
      if (url) {
        const titles = brief.questionLines.filter(line => !line.startsWith('方案檔：')).map(line => {
          const title = line.split(/\r?\n/, 1)[0];
          return title.length > 48 ? [...title].slice(0, 47).join('') + '…' : title;
        });
        brief.questionLines = [...titles, url];
      }
      return { ...brief, owner };
    }));
    return 0;
  }
  if (command === 'board') { console.log(renderBoard(workflowBoard(id, options.run), { all: !!options.all, page })); return 0; }
  if (command === 'off') {
    setWorkflowEnabled(id, false);
    const state = deactivate(id);
    print({ session: id, active: false, runId: state?.runId ?? null, note: '已停用此對話；未取消已派工作。成員與派工狀態以 edict board／sync 及 Orca 為準。' });
    return 0;
  }
  if (command === 'init') {
    if (options.coordinator && !['claude','codex','cursor'].includes(options.coordinator)) throw new Error('coordinator 必須為 claude、codex 或 cursor');
    if (options['mode-confirmed'] && options.coordinator !== 'cursor' && !id.startsWith('cursor:')) throw new Error('--mode-confirmed 僅用於 Cursor 的原生模式確認');
    const previous = readSession(id);
    let imported;
    if (options['import-config']) {
      if (previous) throw new Error('匯入舊設定僅限對話首次 init 前；此對話已有設定。請用 edict config set <角色> --session <本對話ID> --agent <代理> --model <模型ID> 逐角色調整，避免覆寫');
      imported = validateConfig(JSON.parse(fs.readFileSync(options['import-config'], 'utf8')));
    }
    const project = path.resolve(options.project ?? previous?.project ?? process.cwd());
    if (!fs.statSync(project).isDirectory()) throw new Error(`不是工作目錄：${project}`);
    const config = await configure(previous?.config ?? imported, options);
    setWorkflowEnabled(id, true);
    const state = activate(id, config, project, { coordinator: options.coordinator, modeConfirmed: options['mode-confirmed'] });
    if (state.active) bindCodexThread(id);
    const codexConfig = quietAgents(config);
    print({ ...state, ...(codexConfig ? { codexConfig } : {}), note: state.active ? '目前對話已啟用 Edict。接下來直接交代工作，不需每次加命令；其他對話未改動。' : '設定已保存，但尚未啟用。請在 Cursor 原生介面把 Edict 選為此對話的 Custom Mode，確認輸入框顯示模式標記後再完成 init。Orca 的 Cursor CLI 是否支援此介面尚未確認，不可宣稱已啟用。' });
    return 0;
  }
  if (command === 'config') {
    const state = readSession(id);
    if (!state) throw new Error('此對話沒有角色設定，請執行 /edict init');
    if (!sub) {
      if (Object.keys(options).some(k => k !== 'session')) throw new Error('修改設定請用 config set <角色>');
      print(state.config); return 0;
    }
    if (sub !== 'set') throw new Error('用法：edict config set <角色> --agent ... --model ...');
    assertWorkflowOwner(id);
    state.config = settings(state.config, role, options);
    writeSession(state);
    print({ session: id, active: state.active, role, position: options.position || null, ...(options.position ? resolveSettings(state.config, role, options.position) : state.config.roles[role]), note: '僅影響此對話下一次啟動的 worker，不更換執行中的模型。' });
    return 0;
  }
  if (command === 'limits') {
    if (options.executors === undefined) { print(capacityLimits()); return 0; }
    assertWorkflowOwner(id);
    print({ ...setExecutorLimit(options.executors), note: '適用於此 EDICT_HOME 的所有 Run，下一次派工即生效；執行中的成員不受影響。' });
    return 0;
  }
  if (command === 'doctor') return doctor(id);
  if (['dispatch', 'task-create', 'dispatch-ready', 'continue'].includes(command)) {
    throw new Error('新版不提供免核可派工入口；請使用 run、work、team、delegate、review 與 control，並明確指定 --run');
  }
  const workflow = new Workflow(id);
  if (command === 'run') {
    if (options.run) handoffFrozen(workflow, options.run, command, sub);
    if (sub === 'carry') { if (!options.run) throw new Error('用法：run carry --run <舊RunID>'); print(workflow.carry(options.run)); return 0; }
    if (sub === 'objective') {
      if (!options.run || !options.objective || !options['user-quote']) throw new Error('用法：run objective --run <RunID> --objective <新目標> --user-quote <使用者原話>');
      print(workflow.setObjective(options.run, options.objective, options['user-quote'])); return 0;
    }
    if (sub !== 'open' || !options.objective) throw new Error('用法：run open --objective <工作目標>');
    const opened = workflow.open(options.objective, options.carry);
    print({ ...opened, relay: autoRelay(workflow, opened.id, id) }); return 0;
  }
  if (!options.run) throw new Error('必須指定原生 --run；不猜選最近工作');
  handoffFrozen(workflow, options.run, command, sub);
  if (command === 'relay') {
    if (!options.session) throw new Error('relay 必須明確指定 --session');
    const current = relayStatus(options.run);
    // An auto-started relay finds its own pid in the record written by the command that spawned it.
    if (!options.once && relayBlocks(current, id, coordinatorEpoch(workflow.run(options.run))) && current.pid !== process.pid) throw new Error(`此 Run 的 relay 已在執行（程序 ${current.pid ?? '未知'}）；不另開第二個`);
    const codexConfig = quietAgents(readSession(id)?.config);
    if (codexConfig?.changed || codexConfig?.error) console.log(JSON.stringify({ type: 'agent-config', ...codexConfig, note: codexConfig.error ? '無法關閉 Codex 啟動時的更新選單；新代理可能停在更新選單' : '已關閉 Codex 啟動時的更新選單，避免代理停在選單等人回應' }));
    return runRelay(workflow, options.run, { ...options, review: 'worker', remindInterval: options['remind-interval'] ?? 30, stamp: codeStamp, restart: settings => respawnRelay(options.run, settings) });
  }
  if (command !== 'handoff') autoRelay(workflow, options.run, id);
  if (command === 'remind') {
    if (sub === 'receive') { print(workflow.receive(options.run, prompt)); return 0; }
    if (sub === 'requests') { print(workflow.requests(options.run, options.id, page)); return 0; }
    if (sub === 'link' || sub === 'resolve') {
      const links = options.links?.split(',').map(x => x.trim()) || [];
      const spec = options['spec-file'] ? input() : {};
      print(workflow.routeRequest(options.run, options.id, links, options.reason, sub === 'resolve', spec.coverage, spec.keep, spec.supersede)); return 0;
    }
    if (sub === 'add') { if (!options.text) throw new Error('必須指定 --text'); print(workflow.remindAdd(options.run, options.text)); return 0; }
    if (sub === 'remove') { if (!options.id) throw new Error('必須指定 --id'); print(workflow.remindRemove(options.run, options.id)); return 0; }
    if (sub === 'rest' || sub === 'back') { print(workflow.remindRest(options.run, sub === 'rest')); return 0; }
    if (sub === 'ask') { if (!options.text) throw new Error('必須指定 --text <單行問題>'); print(workflow.remindAsk(options.run, options.text, options.file, options.blocks ? options.blocks.split(',').map(x => x.trim()).filter(Boolean) : [], options['spec-file'] ? input() : undefined)); return 0; }
    if (sub === 'reply') {
      print(workflow.reviewReply(options.run, options.id, options.text, options['spec-file'] ? input() : undefined));
      return 0;
    }
    if (sub === 'web') {
      const url = workflow.runtime.ownsRun(options.run) && reviewUrl(options.run, id);
      if (!url) throw new Error('請確認目前是原對話且已啟動常駐 relay');
      print({ url });
      return 0;
    }
    if (sub === 'reopen') { print(workflow.remindReopen(options.run)); return 0; }
    if (sub === 'withdraw') { print(workflow.remindWithdraw(options.run, options.id, options.reason)); return 0; }
    if (sub === 'answer') { if (!options['user-quote']) throw new Error('必須指定 --user-quote "A題號: 答案"'); print(workflow.remindAnswer(options.run, options['user-quote'])); return 0; }
    if (sub === 'log') {
      const limit = options.limit === undefined ? 10 : Number(options.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new Error('--limit 必須是正整數');
      console.log(workflow.checks(options.run, limit).map(x => `${x.at}｜${checkText(x)}${x.stuck?.length ? `\n${x.stuck.map(y => `  - ${y.text}`).join('\n')}` : ''}`).join('\n') || '尚無太監檢查紀錄');
      return 0;
    }
    if (sub === 'list') { const run = workflow.run(options.run); print({ pendingRework:pendingRework(run).map(({number,question,reason,blocks})=>({number,question,reason,blocks})), unusedGrants: unusedGrants(run), feedback: (run.feedback || []).slice(-10), reminders: run.reminders || [], resting: run.resting || null, userQuestion: run.userQuestion || null, laterQuestions: run.laterQuestions || [], last: run.taijian || null }); return 0; }
    if (sub === 'show') { const { previous, ...reminder } = workflow.taijian(options.run); print(reminder); return 0; }
    throw new Error('用法：remind add --text <內容> | remove --id <ID> | rest | back | ask --text <單行問題> --spec-file <JSON檔> [--file <方案檔>] [--blocks <W-ID,...>] | answer --user-quote <原話> | withdraw --id Q1 --reason <原因> | reopen | log [--limit N] | list | show');
  }
  if (command === 'stalls') {
    const rows = workflow.stalls(options.run, { unstick: !!options.unstick });
    print({ checked: rows.length, findings: rows.filter(row => row.findings.length || row.unstick), errors: rows.filter(row => row.error) });
    return 0;
  }
  function input() {
    if (!options['spec-file']) throw new Error('須指定 --spec-file <JSON檔案|->');
    const raw = fs.readFileSync(options['spec-file'] === '-' ? 0 : options['spec-file'], 'utf8');
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('工作輸入必須是 JSON 物件');
    return data;
  }
  if (command === 'work') {
    if (sub === 'show') {
      const view = workflow.show(options.run, options.work, { full: options.full === true, page: options.page === undefined ? undefined : page });
      print(options.work !== undefined || options.full === true ? view : runIndex(view), options.full === true);
      return 0;
    }
    if (sub === 'check') { print(workflow.checkWork(options.run, options.work, options['spec-file'] ? input() : {}, page)); return 0; }
    if (sub === 'add') { print(workflow.add(options.run, input(), { requireRoute: true })); return 0; }
    if (sub === 'plan') {
      if (!options.work) throw new Error('必須指定 --work');
      print(workflow.plan(options.run, options.work, input())); return 0;
    }
    if (sub === 'amend') {
      if (!options.work) throw new Error('必須指定 --work');
      print(workflow.amend(options.run, options.work, input())); return 0;
    }
    if (sub === 'result') {
      if (!options.operation) throw new Error('必須指定 --operation');
      print(workflow.result(options.run, options.operation, input())); return 0;
    }
    throw new Error('work 支援 check、add、amend、plan、result、show');
  }
  if (command === 'team') {
    if (sub === 'send') { const data=input(); print(workflow.message(options.run, role, options.work, data.body, undefined, data.generation, data.kind || 'handoff')); return 0; }
    if (sub === 'forward') { print(workflow.forward(options.run, role)); return 0; }
    if (sub === 'dismiss') {
      if (!role || !options.note) throw new Error('用法：team dismiss <交接ID> --run <RunID> --note <原因>');
      print(workflow.dismiss(options.run, role, options.note)); return 0;
    }
    if (sub === 'swap') {
      if (options.force && options.now) throw new Error('--force 直接停止成員，不與 --now 同用');
      if (options.cancel && ['agent', 'model', 'effort', 'clear-model', 'clear-effort', 'now', 'force'].some(k => options[k] !== undefined)) throw new Error('--cancel 只取消換手安排，不與其他換手選項同用');
      const targets = workflow.swapTargets(options.run, role ? role.split(',').map(x => x.trim()).filter(Boolean) : [], { heads: !!options.heads });
      // One command for "switch these members to that model": save the settings for each member's position first,
      // so every replacement starts with them.
      if (!options.cancel && ['agent', 'model', 'effort', 'clear-model', 'clear-effort'].some(k => options[k] !== undefined)) {
        assertWorkflowOwner(id);
        const state = readSession(id);
        for (const m of targets) state.config = settings(state.config, m.role, { ...options, position: m.position });
        writeSession(state);
      }
      const result = workflow.swap(options.run, targets.map(m => m.id), { interrupt: !!options.now, force: !!options.force, cancel: !!options.cancel });
      // A failed notice is reported but the swap stays arranged; the relay still replaces the member once it ends.
      print(result); return result.members.some(x => x.state === 'blocked') ? 1 : 0;
    }
    if (sub === 'replace') {
      if (!role) throw new Error('用法：team replace <成員ID> --run <RunID> --spec-file <JSON>');
      const result = workflow.replace(options.run, role, input());
      print(result); return result.confirmed === false ? 1 : 0;
    }
    if (sub !== 'ensure' || !role) throw new Error('用法：team ensure <角色> --spec-file <JSON>');
    const result = workflow.launch(options.run, role, 'head', options.work, options.new ? { ...input(), new: true } : input());
    print(result); return result.confirmed === false ? 1 : 0;
  }
  if (command === 'queue') {
    if (sub === 'list') { print((workflow.run(options.run).queue || []).filter(q => options.all || ['queued', 'offered'].includes(q.state))); return 0; }
    if (sub === 'cancel' && role) { print(workflow.cancelQueued(options.run, role)); return 0; }
    if (sub !== 'start' || !role) throw new Error('用法：queue start|cancel <佇列ID> --run <RunID> --session <ID>｜queue list --run <RunID> [--all]');
    const result = workflow.startQueued(options.run, role);
    print(result); return result.confirmed === false ? 1 : 0;
  }
  if (command === 'claim') {
    if (!options.writes) throw new Error('用法：claim --run <RunID> --writes <檔案,...> --session <ID>');
    print(workflow.hanlinClaim(options.run, options.writes.split(',').map(x => x.trim()).filter(Boolean))); return 0;
  }
  if (command === 'delegate') {
    const result = workflow.launch(options.run, sub, 'executor', options.work, input());
    print(result); return result.confirmed === false ? 1 : 0;
  }
  if (command === 'review') {
    if (sub !== 'record' || !options.work) throw new Error('用法：review record --work <ID> --spec-file <JSON>');
    print(workflow.review(options.run, options.work, input())); return 0;
  }
  if (command === 'control') {
    print(workflow.control(options.run, sub, options.work)); return 0;
  }
  if (command === 'sync') { print(runIndex(workflow.sync(options.run))); return 0; }
  if (command === 'revive') { const result = workflow.revive(options.run); print(result); return result.members.some(x => x.state === 'failed') ? 1 : 0; }
  if (command === 'handoff') {
    if (sub === 'cancel') { print(workflow.handoffCancel(options.run)); return 0; }
    if (sub !== 'export') throw new Error('handoff 支援 export、accept、cancel');
    if (!options.to && (options.model || options.effort)) throw new Error('--model／--effort 只能搭配 --to');
    if (options.effort && !options.model) throw new Error('--effort 必須搭配 --model');
    const packet = workflow.handoffExport(options.run, options.note, { freshRun: !!options['fresh-run'] });
    const file = path.join(home(), 'handoffs', `${packet.id}.json`);
    atomicJSON(file, packet);
    const { token, ...summary } = packet;
    if (options.to) {
      let launch, launchError;
      try { launch = workflow.handoffLaunch(file, packet, { agent: options.to, model: options.model, effort: options.effort }); }
      catch (error) { launchError = { message: error.message, code: error.code ?? null, receipt: error.receipt ?? null }; }
      print({ ...summary, file, launch: launch ?? null, launchError: launchError ?? null,
        next: launch ? `已在 Orca 開啟接手對話（${options.to}${options.model ? ` ${options.model}` : ''}），它會執行 handoff accept。本對話先處理完已收到的喚醒訊息；接手後本對話對此 Run 的命令會被 Orca 拒絕，relay 在下一輪自行結束。`
          : `開啟接手對話失敗或結果未知：${launchError.message}。先在 Orca 確認是否已出現新的對話分頁；沒有時才請使用者自行開新對話並執行 handoff accept --file ${JSON.stringify(file)}，不要重複啟動。` });
      return launch ? 0 : 1;
    }
    print({ ...summary, file, next: `請使用者開啟另一個 Orca 對話（尚未協調任何 Run），在該對話執行 edict handoff accept --file ${JSON.stringify(file)}。接手後本對話對此 Run 的命令會被 Orca 拒絕；交棒前先處理完已收到的喚醒訊息。本對話的 relay 不隨交棒移轉：接手對話完成接手時會在背景啟動自己的 relay，本對話的 relay 在下一輪發現不再是 owner 後自行結束。` });
    return 0;
  }
  if (command === 'recover') {
    if (!options.operation) throw new Error('必須指定 --operation');
    if (options.resolve) { print(workflow.resolve(options.run, options.operation, { outcome: options.resolve, message: options.message, reason: options.reason })); return 0; }
    if (options.message || options.reason) throw new Error('--message 與 --reason 只能搭配 --resolve');
    print(workflow.recover(options.run, options.operation)); return 0;
  }
  throw new Error('未支援的工作操作');
}

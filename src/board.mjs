// Text status board: what the root is waiting on and what each member under it is doing, as padded Markdown tables
// that read the same raw in a terminal and rendered in a chat. Pure rendering over workflowBoard() data.

// East Asian wide and fullwidth code points and default-emoji symbols take two terminal columns; combining marks,
// the zero-width joiner and variation selectors take none.
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3FFFD}]|\p{Emoji_Presentation}/u;
const ZERO = /\p{M}|[​-‍︀-️]/u;
export const displayWidth = value => [...String(value)].reduce((total, char) => total + (ZERO.test(char) ? 0 : WIDE.test(char) ? 2 : 1), 0);

export function table(headers, rows) {
  // A literal pipe or line break inside a cell would break the row.
  const cells = [headers, ...rows].map(row => row.map(cell => String(cell ?? '').replace(/\|/g, '｜').replace(/\s+/gu, ' ').trim()));
  const widths = headers.map((_, column) => Math.max(...cells.map(row => displayWidth(row[column]))));
  const line = row => `| ${row.map((cell, column) => cell + ' '.repeat(widths[column] - displayWidth(cell))).join(' | ')} |`;
  return [line(cells[0]), `|${widths.map(width => '-'.repeat(width + 2)).join('|')}|`, ...cells.slice(1).map(line)].join('\n');
}

// One 太監 check (see Workflow.remind) in a line; `edict remind log` lists the recent ones in full.
export function checkText(check) {
  if (check.result === 'muted') return `不提醒（${check.reason}）`;
  if (check.result === 'quiet') return '沒有卡住的事';
  const status = check.delivered === false
    ? (check.exhausted ? '未送達，已達重試上限' : '未送達，若仍卡住將於下次檢查重試')
    : check.sent ? '已提醒太子' : '同一批已提醒過';
  return `卡住 ${check.stuck.map(x => `${x.key} ${x.minutes} 分鐘`).join('、')}，${status}`;
}
function age(at, now) {
  const elapsed = now - Date.parse(at);
  if (!at || !Number.isFinite(elapsed)) return '未觀測';
  if (elapsed < 60_000) return '剛剛';
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分鐘前`;
  if (elapsed < 172_800_000) return `${Math.floor(elapsed / 3_600_000)} 小時前`;
  return `${Math.floor(elapsed / 86_400_000)} 天前`;
}

// outstanding covers every unfinished operation of the member; operationState only the one bound to its Dispatch.
const pendingStates = node => node.outstanding?.length ? node.outstanding : ['submitted', 'accepted', 'unknown'].includes(node.operationState) ? [node.operationState] : [];
const controlState = run => run.archived ? '已封存' : run.cancelled ? '已取消' : run.enabled === false ? '已停用' : run.paused ? '已暫停' : '進行中';

// The root's activity is derived from stored state only; Edict cannot observe the conversation itself.
// Done and Cancelled are closed; every other status still needs work.
const unfinished = items => items.filter(item => !['Done', 'Cancelled'].includes(item.status));

export function rootActivity(run) {
  if (run.archived) return '已交棒，此 Run 封存為唯讀';
  if (run.cancelled) return '已取消整個 Run';
  if (run.enabled === false) return '已停用（off），不推進新工作';
  const waiting = [
    ...(run.failedReviewCount ? [run.failedReviewCount+' 個附件待太子補送'] : []),
    ...(run.items.some(item => item.gitPending) ? ['等待 Git 重新查證'] : []),
    ...(run.pending.ownerRequired.length ? [`${run.pending.ownerRequired.length} 則訊息待轉送`] : []),
    ...(run.pending.unknown.length ? [`${run.pending.unknown.length} 個操作結果未知待 recover`] : []),
    ...(!run.userQuestion && run.items.some(item=>item.reviewStep) ? ['審查頁無待答題'] : []),
    ...(run.items.some(item => item.status === 'Review') ? [`${run.items.filter(item => item.status === 'Review').length} 項待核可或驗收`] : []),
  ];
  const open = unfinished(run.items).length;
  const activity = waiting.length ? `待處理：${waiting.join('、')}`
    : run.pending.inFlight.length ? `等待下屬回報（${run.pending.inFlight.length} 個在途操作）`
    : open ? `沒有在途工作，${open} 項未完成待推進`
    : run.items.some(item => item.status === 'Done') ? '團隊工作已結案'
    : run.items.length ? '全部工作已取消' : '尚未建立工作項目';
  return run.paused ? `已暫停（不准入新派工）；${activity}` : activity;
}

function memberState(node) {
  if (node.retired) return '已停用';
  const pending = pendingStates(node);
  if (pending.includes('unknown')) return '結果未知';
  if (pending.includes('submitted')) return '派工送出中';
  if (pending.includes('accepted')) return node.workerState ? `執行中（${node.workerState}）` : '執行中';
  if (node.operationState === 'settled') return node.position === 'head' ? '待命（上一輪已結束）' : '已結束';
  if (node.operationState === 'message-delivered') return '已收到訊息';
  return node.operationState || '尚未派工';
}

// Default view: every head, and executors only while in flight; finished or retired members are counted instead.
// The tree prefix is ASCII: box-drawing characters are double width in some CJK consoles.
function memberRows(run, now, all) {
  const rows = [];
  let hidden = 0;
  const visit = (node, depth) => {
    const children = node.children.flatMap(child => visit(child, depth + 1));
    const keep = all || node.memberId === 'root' || pendingStates(node).length > 0 || !node.retired && node.position !== 'executor' || children.length > 0;
    if (!keep) { hidden++; return []; }
    const root = node.memberId === 'root';
    return [[`${depth ? `${'-'.repeat(depth)} ` : ''}${node.title}`, node.work || '-',
      root ? rootActivity(run) : node.assignment, root ? controlState(run) : memberState(node),
      root ? (run.lastRootAction ? age(run.lastRootAction.at, now) : '-') : age(node.observedAt, now),
      root ? 'root' : node.memberId.slice(0, 8)], ...children];
  };
  for (const node of run.hierarchy) rows.push(...visit(node, 0));
  return { rows, hidden };
}

const PAGE_SIZE = 3;
function questionPage(run, requested) {
  const later = run.laterQuestions || [];
  const count = run.userQuestion ? 1 + later.length : 0;
  const pages = Math.ceil(count / PAGE_SIZE);
  if (!count) return { page: 1, pages, lines: [], label: null };
  const page = Math.min(requested, pages);
  const start = (page - 1) * PAGE_SIZE;
  const rows = start ? later.slice(start - 1, start + PAGE_SIZE - 1) : [run.userQuestion, ...later.slice(0, PAGE_SIZE - 1)];
  const first = rows[0];
  const status = q => q.withdrawalRequest ? '等待太子處理撤回要求'
    : q.parts?.some(p => p.waiting) ? '待太子回覆'
    : q.execution ? '請在審查頁授權，文字回覆僅供討論'
    : ['discussion','clarification'].includes(q.kind) ? '審查頁討論'
    : q.parts?.length > 1 || ['proposal','report','artifact'].includes(q.kind) ? '審查頁處理' : '';
  const lines = rows.flatMap(q => [
    'Q' + (q.number || 1) + (count > 1 && status(q) ? ' ' + status(q) + ' · ' : ' ') + q.question, ...(q.file ? ['方案檔：' + q.file] : []),
  ]);
  const all = [run.userQuestion, ...later];
  const waiting = all.filter(status).length;
  const groups = [...new Set(all.map(status))].map(label => (label || '待答') + ' ' + all.filter(q => status(q) === label).length + ' 題');
  const label = waiting && all.some(q => status(q) && !q.withdrawalRequest)
    ? count === 1 ? 'Q' + (first.number || 1) + ' ' + status(first) : groups.join('，') + '，第 ' + page + '/' + pages + ' 頁'
    : waiting ? `待答 ${count-waiting} 題，待太子處理撤回 ${waiting} 題，第 ${page}/${pages} 頁` : count === 1
    ? `Q${first.number || 1}，請輸入 A${first.number || 1}: 答案，待答 1 題`
    : `待答 ${count} 題，第 ${page}/${pages} 頁，任選一題，例 A${first.number || 1}: 答案`;
  return { first, page, pages, lines, label, count, waiting };
}
// One short line for a status bar: whether the user must act, else what the root waits on, and the open work count.
export function briefLine(run, now = Date.now(), view = questionPage(run, 1)) {
  const open = unfinished(run.items).length;
  const state = controlState(run);
  const main = view.waiting ? view.label : run.userQuestion ? `等你回答（${view.label}，${age(view.first.at, now)}提出）`
    : run.resting ? '你休息中，太監暫停提醒'
    : run.pending.ownerRequired.length || run.pending.unknown.length ? '太子有待處理的轉送或未知結果'
    : run.items.some(item => item.status === 'Review') ? '有工作待核可或驗收'
    : run.pending.inFlight.length ? `下屬工作中（${run.pending.inFlight.length} 項）`
    : run.items.some(item => item.gitPending) ? '等待 Git 重新查證'
    : open ? '太子待推進'
    : run.requestCount ? '太子待核對訊息' : run.items.length ? '全部完成' : '尚未建立工作';
  return `Edict${state === '進行中' ? '' : `（${state}）`}｜${main}｜未完成 ${open}` +
    (run.requestCount ? `｜待核對 ${run.requestCount}` : '');
}

// The fields a status box draws: the short line, the root's and the eunuch's state, the open question and the open work.
export function briefOf(run, now = Date.now(), page = 1) {
  const view = questionPage(run, page);
  return { runId: run.runId, line: briefLine(run, now, view), state: controlState(run), root: rootActivity(run),
    eunuch: run.check ? `${age(run.check.at, now)}檢查：${checkText(run.check)}` : '尚未檢查',
    question: view.first?.question || null, questionAge: view.first ? age(view.first.at, now) : null,
    questionLabel: view.label, questionFile: view.first?.file || null,
    ...(view.waiting && { questionSummary: view.label }),
    questionLines: view.lines, questionPage: view.page, questionPages: view.pages,
    requestCount: run.requestCount || 0,
    open: unfinished(run.items).map(({ id, title, status, reviewStep }) => ({ id, title, status, ...(reviewStep && {reviewStep}) })) };
}

// Cancelled items are closed and listed only with --all; a line says how many were left out.
function workTable(run, all) {
  if (!run.items.length) return ['工作項目：（尚無）'];
  const shown = all ? run.items : run.items.filter(item => item.status !== 'Cancelled');
  const hidden = run.items.length - shown.length;
  return [
    ...(shown.length ? [table(['工作', '標題', '狀態', '世代'], shown.map(item => [item.id, item.title, item.status, item.generation]))] : []),
    ...(hidden ? [`${shown.length ? '\n' : ''}另有 ${hidden} 項已取消的工作未列出（--all 顯示全部）`] : []),
  ];
}

export function renderBoard(runs, { now = Date.now(), all = false, page = 1 } = {}) {
  if (!runs.length) return '此對話沒有可顯示的 Run；請先 run open，或以 --run 指定已封存的 Run。';
  return runs.map(run => {
    const { rows, hidden } = memberRows(run, now, all);
    const action = run.lastRootAction;
    const view = questionPage(run, page);
    const questions = view.count === 1 && !view.waiting
      ? [`待使用者回答（${view.label}，${age(view.first.at, now)}提出）：${view.first.question}`, ...view.lines.slice(1)]
      : view.first ? [view.label, ...view.lines] : [];
    const pending = [
      ...(run.requestCount ? [`尚有 ${run.requestCount} 則使用者訊息待核對（remind requests）`] : []),
      ...run.pending.ownerRequired.map(x => `訊息 ${x.messageId} 需要原對話轉送（edict relay 或 team forward；無法轉送時 team dismiss）`),
      ...run.pending.unknown.map(x => `操作 ${x.operationId}（${x.role}/${x.position}）結果未知，由原發起者 recover`),
    ];
    return [
      `Edict 狀態｜Run ${run.runId}｜${controlState(run)}`,
      `主軸：${run.objective || '（未記錄目標）'}`,
      `太子：${rootActivity(run)}${action ? `｜最後動作 ${action.action}${action.work ? ` ${action.work}` : ''}（${age(action.at, now)}）` : ''}`,
      `太監：${run.check ? `${age(run.check.at, now)}檢查：${checkText(run.check)}` : '尚未檢查'}｜上次寄信 ${run.taijian ? `${age(run.taijian.at, now)}${run.taijian.delivered ? '' : '（未送達）'}` : '無'}｜額外提醒 ${run.reminders} 則`,
      ...(run.resting ? [`使用者休息中（${age(run.resting.at, now)}開始）：使用者傳任何訊息時先執行 remind back，並告知已解除休息模式`] : []),
      ...questions,
      '',
      table(['官員', '工作', '目前任務', '狀態', '最後觀測', '成員'], rows),
      ...(hidden ? ['', `另有 ${hidden} 位已結束或已停用的成員未列出（--all 顯示全部）`] : []),
      '',
      ...workTable(run, all),
      ...(pending.length ? ['', '待太子處理：', ...pending.map(line => `- ${line}`)] : []),
      '',
      `官員的狀態與最後觀測取自最後一次 sync（relay 只在有成員結束時更新）；要更新先執行 edict sync --run ${run.runId}。`,
    ].join('\n');
  }).join('\n\n');
}

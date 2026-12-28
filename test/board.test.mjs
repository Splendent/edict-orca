import test from 'node:test';
import assert from 'node:assert/strict';
import { displayWidth, table, rootActivity, renderBoard, briefLine, briefOf } from '../src/board.mjs';

const node = (overrides = {}) => ({ memberId: 'aaaaaaaa-0000', role: 'zhongshu', position: 'head', title: '中書令', assignment: '協調與交接', work: null,
  operationState: 'settled', workerState: 'completed', observedAt: '2026-01-01T00:00:00.000Z', retired: false, outstanding: [], children: [], ...overrides });
const run = (overrides = {}) => ({ runId: 'run-test', objective: '完成測試目標', enabled: true, paused: false, cancelled: false, archived: null,
  hierarchy: [node({ memberId: 'root', role: 'taizi', position: 'coordinator', title: '太子', assignment: '需求與工作控制', operationState: null, workerState: null, observedAt: null })],
  items: [], pending: { ownerRequired: [], unknown: [], inFlight: [] }, reminders: 0, taijian: null, lastRootAction: null, ...overrides });
const now = Date.parse('2026-01-01T00:10:00.000Z');

test('display width counts CJK and emoji symbols as two columns and zero-width marks as none', () => {
  assert.equal(displayWidth('中書令'), 6);
  assert.equal(displayWidth('W-001'), 5);
  assert.equal(displayWidth('（測）｜'), 8);
  assert.equal(displayWidth('✅ok'), 4);
  assert.equal(displayWidth('é'), 1);
  assert.equal(displayWidth('⚠️'), 1);
});

test('table pads cells to the widest display width and keeps pipes and line breaks out of cells', () => {
  assert.equal(table(['官員', 'ID'], [['中書令', 'a']]), ['| 官員   | ID |', '|--------|----|', '| 中書令 | a  |'].join('\n'));
  const lines = table(['官員', 'ID'], [['中書令', 'a|b'], ['x', '多行\n內容']]).split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[2], '| 中書令 | a｜b      |');
  assert.equal(lines[3], '| x      | 多行 內容 |');
});

test('root activity reflects control state, pending work for the root and in-flight operations', () => {
  const grant = run({ userQuestion: { number: 2, question: '允許寫入？', execution: { writes: ['a.ts'] } } });
  assert.match(briefLine(grant), /Q2 請在審查頁授權，文字回覆僅供討論/);
  assert.equal(rootActivity(run()), '尚未建立工作項目');
  assert.equal(rootActivity(run({ items: [{ id: 'W-001', status: 'Done' }] })), '團隊工作已結案');
  assert.equal(rootActivity(run({ items: [{ id: 'W-001', status: 'Todo' }] })), '沒有在途工作，1 項未完成待推進');
  assert.equal(rootActivity(run({ items: [{ id: 'W-001', status: 'WIP' }], pending: { ownerRequired: [], unknown: [], inFlight: [{}, {}] } })), '等待下屬回報（2 個在途操作）');
  const waiting = run({ paused: true, items: [{ id: 'W-001', status: 'Review' }], pending: { ownerRequired: [{ messageId: 'm1' }], unknown: [{ operationId: 'o1', role: 'bingbu', position: 'executor' }], inFlight: [{}] } });
  assert.equal(rootActivity(waiting), '已暫停（不准入新派工）；待處理：1 則訊息待轉送、1 個操作結果未知待 recover、1 項待核可或驗收');
  assert.equal(rootActivity(run({ cancelled: true })), '已取消整個 Run');
  assert.equal(rootActivity(run({ enabled: false })), '已停用（off），不推進新工作');
  assert.equal(rootActivity(run({ archived: true })), '已交棒，此 Run 封存為唯讀');
});

test('board lists heads and in-flight executors, counts finished members, and shows everyone with all', () => {
  const tree = run({ items: [{ id: 'W-001', title: '實作功能', status: 'WIP', generation: 1 }],
    pending: { ownerRequired: [{ messageId: 'm1' }], unknown: [], inFlight: [{}] },
    taijian: { at: '2026-01-01T00:05:00.000Z', delivered: true }, reminders: 2,
    check: { at: '2026-01-01T00:08:00.000Z', result: 'stuck', stuck: [{ key: 'owner:m1', minutes: 32 }], sent: false },
    userQuestion: { at: '2026-01-01T00:04:00.000Z', question: '要用 A 還是 B？' },
    lastRootAction: { action: 'pause', work: 'W-001', at: '2026-01-01T00:09:30.000Z' } });
  tree.hierarchy[0].children = [node({ children: [
    node({ memberId: 'bbbbbbbb-1111', role: 'bingbu', position: 'executor', title: '兵部郎中', assignment: '寫入檔案', work: 'W-001', operationState: 'accepted', workerState: 'ready', observedAt: '2026-01-01T00:07:00.000Z', outstanding: ['accepted'] }),
    node({ memberId: 'cccccccc-2222', role: 'bingbu', position: 'executor', title: '兵部郎中', assignment: '已完成的子工作', work: 'W-001' }),
  ] }), node({ memberId: 'dddddddd-3333', title: '侍中', retired: true })];
  const text = renderBoard([tree], { now });
  assert.match(text, /^Edict 狀態｜Run run-test｜進行中\n主軸：完成測試目標\n太子：待處理：1 則訊息待轉送｜最後動作 pause W-001（剛剛）\n太監：2 分鐘前檢查：卡住 owner:m1 32 分鐘，同一批已提醒過｜上次寄信 5 分鐘前｜額外提醒 2 則\n待使用者回答（Q1，請輸入 A1: 答案，待答 1 題，6 分鐘前提出）：要用 A 還是 B？\n/);
  // Column widths by hand: 11 (-- 兵部郎中), 5 (W-001), 22 (待處理：1 則訊息待轉送), 20 (待命（上一輪已結束）), 9 (10 分鐘前), 8.
  const lines = text.split('\n').filter(x => !x.startsWith('待使用者回答')), pad = count => ' '.repeat(count);
  assert.equal(lines[5], `| 官員${pad(7)} | 工作${pad(1)} | 目前任務${pad(14)} | 狀態${pad(16)} | 最後觀測${pad(1)} | 成員${pad(4)} |`);
  assert.equal(lines[7], `| 太子${pad(7)} | -${pad(4)} | 待處理：1 則訊息待轉送 | 進行中${pad(14)} | 剛剛${pad(5)} | root${pad(4)} |`);
  assert.equal(lines[8], `| - 中書令${pad(3)} | -${pad(4)} | 協調與交接${pad(12)} | 待命（上一輪已結束） | 10 分鐘前 | aaaaaaaa |`);
  assert.equal(lines[9], `| -- 兵部郎中 | W-001 | 寫入檔案${pad(14)} | 執行中（ready）${pad(5)} | 3 分鐘前${pad(1)} | bbbbbbbb |`);
  assert.doesNotMatch(text, /已完成的子工作|dddddddd/);
  assert.match(text, /另有 2 位已結束或已停用的成員未列出（--all 顯示全部）/);
  assert.match(text, /\n\| W-001 \| 實作功能 \| WIP  \| 1    \|\n/);
  assert.match(text, /待太子處理：\n- 訊息 m1 需要原對話轉送/);
  assert.match(text, /最後一次 sync（relay 只在有成員結束時更新）；要更新先執行 edict sync --run run-test。$/);
  const everyone = renderBoard([tree], { now, all: true });
  assert.match(everyone, /已完成的子工作 +\| 已結束/);
  assert.match(everyone, /- 侍中 +\| - +\| 協調與交接 +\| 已停用/);
  assert.doesNotMatch(everyone, /未列出/);
});

test('board keeps a member whose later continuation is unknown or submitted even when its Dispatch operation settled', () => {
  const tree = run();
  tree.hierarchy[0].children = [node({ children: [
    node({ memberId: 'eeeeeeee-4444', position: 'executor', title: '兵部郎中', assignment: '續辦修正', work: 'W-001', outstanding: ['unknown'] }),
    node({ memberId: 'ffffffff-5555', position: 'executor', title: '刑部郎中', assignment: '驗收', work: 'W-001', outstanding: ['submitted'] }),
  ] })];
  const text = renderBoard([tree], { now });
  assert.match(text, /-- 兵部郎中 \| W-001 \| 續辦修正 +\| 結果未知 +\|/);
  assert.match(text, /-- 刑部郎中 \| W-001 \| 驗收 +\| 派工送出中 +\|/);
  assert.doesNotMatch(text, /未列出/);
});

test('board reports an unobserved member, an undelivered reminder and the empty case', () => {
  const tree = run({ taijian: { at: '2026-01-01T00:00:00.000Z', delivered: false } });
  tree.hierarchy[0].children = [node({ operationState: 'submitted', workerState: null, observedAt: null, outstanding: undefined })];
  const text = renderBoard([tree], { now });
  assert.match(text, /派工送出中 +\| 未觀測/);
  assert.match(text, /太監：尚未檢查｜上次寄信 10 分鐘前（未送達）/);
  assert.match(text, /工作項目：（尚無）/);
  assert.match(renderBoard([]), /沒有可顯示的 Run/);
});

test('the brief line says first whether the user must act, then what the root waits on, and counts every unfinished item', () => {
  const items = [{ id: 'W-001', status: 'Blocked' }, { id: 'REL-1', status: 'Blocked' }, { id: 'W-002', status: 'Done' }];
  assert.equal(briefLine(run({ items, userQuestion: { at: '2026-01-01T00:05:00.000Z', question: '甲或乙' } }), now), 'Edict｜等你回答（Q1，請輸入 A1: 答案，待答 1 題，5 分鐘前提出）｜未完成 2');
  assert.equal(briefLine(run({ items, userQuestion: { at: '2026-01-01T00:05:00.000Z', question: '甲或乙', number: 2 }, laterQuestions: [{ number: 3 }] }), now), 'Edict｜等你回答（待答 2 題，第 1/1 頁，任選一題，例 A2: 答案，5 分鐘前提出）｜未完成 2');
  assert.equal(briefLine(run({ items, resting: { at: '2026-01-01T00:00:00.000Z' } }), now), 'Edict｜你休息中，太監暫停提醒｜未完成 2');
  assert.equal(briefLine(run({ items, pending: { ownerRequired: [], unknown: [], inFlight: [{}] } }), now), 'Edict｜下屬工作中（1 項）｜未完成 2');
  assert.equal(briefLine(run({ items, paused: true }), now), 'Edict（已暫停）｜太子待推進｜未完成 2');
  assert.equal(briefLine(run({ items: [{ id: 'W-002', status: 'Done' }] }), now), 'Edict｜全部完成｜未完成 0');
});

test('the board and brief show all pending questions and files, with one answer prompt', () => {
  const current = run({ userQuestion: { number: 4, at: now, question: '甲或乙？' },
    laterQuestions: [{ number: 5, question: '丙或丁？', file: 'C:/plans/b.jpg' }, { number: 6, question: '戊或己？' }] });
  const lines = ['Q4 甲或乙？', 'Q5 丙或丁？', '方案檔：C:/plans/b.jpg', 'Q6 戊或己？'];
  assert.deepEqual(briefOf(current, now).questionLines, lines);
  const text = renderBoard([current], { now });
  assert.ok(text.includes('甲或乙？\n' + lines.slice(1).join('\n')));
  assert.match(text, /任選一題，例 A4: 答案/);
  assert.deepEqual(briefOf(run(), now).questionLines, []);
});

test('the brief fields carry the whole question with its plan file and age', () => {
  const brief = briefOf(run({ userQuestion: { at: '2026-01-01T00:05:00.000Z', question: '甲 照示意圖／乙 再改', file: 'C:/plans/mock.jpg' } }), now);
  assert.equal(brief.question, '甲 照示意圖／乙 再改');
  assert.equal(brief.questionFile, 'C:/plans/mock.jpg');
  assert.equal(brief.questionAge, '5 分鐘前');
});

test('cancelled work is closed: not counted as unfinished, and left off the board unless --all', () => {
  const items = [{ id: 'W-001', title: '特效', status: 'Cancelled', generation: 1 }, { id: 'W-002', title: '敵人', status: 'Todo', generation: 1 }];
  assert.equal(rootActivity(run({ items })), '沒有在途工作，1 項未完成待推進');
  assert.equal(briefLine(run({ items }), now), 'Edict｜太子待推進｜未完成 1');
  assert.deepEqual(briefOf(run({ items }), now).open.map(x => x.id), ['W-002']);
  const board = renderBoard([run({ items })], { now });
  assert.doesNotMatch(board, /W-001/);
  assert.match(board, /另有 1 項已取消的工作未列出（--all 顯示全部）/);
  assert.match(renderBoard([run({ items })], { now, all: true }), /\| W-001 \| 特效 \| Cancelled/);
  assert.equal(rootActivity(run({ items: [items[0]] })), '全部工作已取消');
});

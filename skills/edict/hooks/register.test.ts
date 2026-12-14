import { expect, test } from 'claude-code/testing'

import { isOrcaWake, parseBoard, sessionOf, summary } from './register'

test('board text gives header lines and work item rows', async () => {
  const board = parseBoard([
    'Edict 狀態｜Run run_x｜進行中',
    '待使用者回答（1 分鐘前提出）：甲 或 乙',
    '',
    '| 官員 | 工作 | 目前任務 | 狀態 | 最後觀測 | 成員 |',
    '|------|------|----------|------|----------|------|',
    '| 太子 | -    | 待推進   | 進行中 | 2 天前 | root |',
    '',
    '| 工作  | 標題 | 狀態    | 世代 |',
    '|-------|------|---------|------|',
    '| W-001 | 特效 | Blocked | 1    |',
    '| W-002 | 敵人 | Done    | 1    |',
  ].join('\n'))
  expect(board.header).toEqual(['Edict 狀態｜Run run_x｜進行中', '待使用者回答（1 分鐘前提出）：甲 或 乙'])
  expect(board.items).toEqual([
    { id: 'W-001', title: '特效', status: 'Blocked' },
    { id: 'W-002', title: '敵人', status: 'Done' },
  ])
})

test('the status line keeps the Run state, the open question, the root and eunuch lines, and the open work count', async () => {
  const line = summary(parseBoard([
    'Edict 狀態｜Run run_x｜進行中',
    '主軸：完成目標',
    '待使用者回答（1 分鐘前提出）：甲 或 乙',
    '太子：等待下屬回報',
    '太監：3 分鐘前檢查：不提醒',
    '| 工作  | 標題 | 狀態    | 世代 |',
    '| W-001 | 特效 | Blocked | 1    |',
    '| W-002 | 敵人 | Done    | 1    |',
  ].join('\n')))
  expect(line).toBe('Edict｜Run run_x｜進行中｜待使用者回答（1 分鐘前提出）：甲 或 乙｜太子：等待下屬回報｜太監：3 分鐘前檢查：不提醒｜未完成 1')
})

test('the Edict session comes from the --session of an edict command, not from other commands', async () => {
  expect(sessionOf('EDICT_HOME=C:/h node C:/x/scripts/edict.mjs board --session claude:57e1 --run run_x')).toBe('claude:57e1')
  expect(sessionOf('node "C:/x/edict.mjs" context --session "claude:57e1"')).toBe('claude:57e1')
  expect(sessionOf('git log --session claude:no')).toBe(null)
  expect(sessionOf('node C:/x/edict.mjs help')).toBe(null)
})

test('an Orca wake line is not the user speaking', async () => {
  expect(isOrcaWake('You have 1 orchestration message. Run `orca orchestration check --run run_x`')).toBe(true)
  expect(isOrcaWake('\nYou have 3 orchestration messages. Run ...')).toBe(true)
  expect(isOrcaWake('我回來了，繼續')).toBe(false)
  expect(isOrcaWake('為什麼 You have 1 orchestration message 會出現？')).toBe(false)
})

test('outside an active Edict conversation a user message only checks status, with the configured EDICT_HOME', { options: { edictHome: 'C:/edict-home' } }, async ($, on) => {
  const calls: { argv: readonly string[]; env?: Record<string, string> }[] = []
  on('process.run', (_, e) => {
    calls.push({ argv: e.argv, env: e.init?.env as Record<string, string> | undefined })
    return { value: { exitCode: 0, stdout: '{"active":false}', stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 's1' }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: '繼續', asUser: true })
  expect(toasts).toEqual([])
  expect(calls.length).toBe(1)
  expect(calls[0]?.argv.slice(2)).toEqual(['status', '--session', 'claude:s1'])
  expect(calls[0]?.argv.slice(0, 2)).toEqual(['node', 'C:/skills/edict/scripts/edict.mjs'])
  expect(calls[0]?.env).toEqual({ EDICT_HOME: 'C:/edict-home' })
})

test('after the conversation runs an edict command, a user message is checked under that Edict session, not the Claude id', async ($, on) => {
  const sessions: string[] = []
  on('process.run', (_, e) => {
    const i = e.argv.indexOf('--session')
    if (i > 0) sessions.push(e.argv[i + 1] ?? '')
    return { value: { exitCode: 0, stdout: '{"active":false}', stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 'resumed-id' }))
  on('ui.status', () => ({ value: undefined }))
  on('tool.call', () => ({ result: 'ok' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.tool.call({ tool: 'Bash', command: 'node C:/x/scripts/edict.mjs context --session claude:57e1' })
  sessions.length = 0
  await $.prompt.submit({ text: '繼續', asUser: true })
  expect(sessions.length > 0 && sessions.every(s => s === 'claude:57e1')).toBe(true)
})

import { expect, test } from 'claude-code/testing'

import { isOrcaWake, sessionOf } from './register'

test('the Edict session comes from the --session of an edict command, not from other commands', async () => {
  expect(sessionOf('EDICT_HOME=C:/h node C:/x/scripts/edict.mjs board --session claude:57e1 --run run_x')).toBe('claude:57e1')
  expect(sessionOf('node "C:/x/edict.mjs" context --session "claude:57e1"')).toBe('claude:57e1')
  expect(sessionOf('git log --session claude:no')).toBe(null)
  expect(sessionOf('edict.cmd init --session claude:abc')).toBe('claude:abc')
  // A shell variable or a placeholder is not a session id; the band keeps the last literal one.
  expect(sessionOf('node C:/x/edict.mjs board --session $s --run run_x')).toBe(null)
  expect(sessionOf('node C:/x/edict.mjs board --session $env:EDICT_SESSION')).toBe(null)
  expect(sessionOf('node C:/x/edict.mjs board --session <ID>')).toBe(null)
  expect(sessionOf('node C:/x/edict.mjs board --session claude:57e1;')).toBe('claude:57e1')
  expect(sessionOf('node C:/x/edict.mjs help')).toBe(null)
})

test('the coordinator uses only Edict while a worker retains ordinary tools', async ($, on) => {
  let role = 'inactive', hits = 0, opened = 0
  on('session.id', () => ({ value: 'abc' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('process.run', (_, e) => {
    if (e.argv[3] === '--opened-preview') opened++
    if (e.argv[3] === '--check-preview' && e.argv[4] !== 'media-preview/registered.png')
      return { value: { exitCode: 1, stdout: '', stderr: 'invalid preview' } } as never
    const stdout = e.argv[1].endsWith('coordinate.mjs') ? (e.argv[3] ? JSON.stringify({scope:'fixture',text:e.argv[3]}) : role) : '[]'
    return { value: { exitCode: 0, stdout, stderr: '' } } as never
  })
  on('tool.call', () => { hits++; return { result: 'called' } })
  await $.tool.call({ tool: 'Bash', command: 'edict init --session claude:abc' })
  role = 'owner'
  for (const tool of ['Bash', 'Read', 'WebSearch', 'WebFetch', 'Write', 'mcp__other__search']) {
    const response = await $.tool.call({ tool, command: 'echo test', file_path: 'test', url: 'https://example.org', prompt: 'test', content: 'x' } as never)
    expect(!!response.deny).toBe(true)
  }
  const sent = await $.tool.call({ tool: 'mcp__edict__coordinate', action: 'team ensure', target: 'hanlin', spec: { title: '查證' } } as never)
  expect(JSON.parse(String(sent.result)).target).toBe('hanlin')
  expect(hits).toBe(1)
  role = 'worker'
  await $.tool.call({ tool: 'Bash', command: 'echo test' })
  role = 'inactive'
  await $.tool.call({ tool: 'Bash', command: 'echo test' })
  expect(hits).toBe(3)
  role = 'owner'
  const image = (name:string) => $.tool.call({ tool: 'Read', file_path: 'media-preview/'+name } as never)
  expect(!!(await image('other.png')).deny).toBe(true)
  expect(opened).toBe(0)
  expect((await image('registered.png')).result).toBe('called')
  expect(opened).toBe(1)
})

test('an Orca wake line is not the user speaking', async () => {
  expect(isOrcaWake('You have 1 orchestration message. Run `orca orchestration check --run run_x`')).toBe(true)
  expect(isOrcaWake('\nYou have 3 orchestration messages. Run orca orchestration check --run run_x')).toBe(true)
  expect(isOrcaWake('我回來了，繼續')).toBe(false)
  expect(isOrcaWake('為什麼 You have 1 orchestration message 會出現？')).toBe(false)
})

test('outside an active Edict conversation a user message only asks for the brief board, with the configured EDICT_HOME', { options: { edictHome: 'C:/edict-home' } }, async ($, on) => {
  const calls: { argv: readonly string[]; env?: Record<string, string> }[] = []
  on('process.run', (_, e) => {
    calls.push({ argv: e.argv, env: e.init?.env as Record<string, string> | undefined })
    return { value: { exitCode: 0, stdout: '[]', stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 's1' }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: '繼續', asUser: true })
  expect(toasts).toEqual([])
  expect(calls.length).toBe(1)
  expect(calls[0]?.argv.slice(2)).toEqual(['board', '--brief', '--session', 'claude:s1'])
  expect(calls[0]?.argv.slice(0, 2)).toEqual(['node', 'C:/skills/edict/scripts/edict.mjs'])
  expect(calls[0]?.env).toEqual({ EDICT_HOME: 'C:/edict-home' })
})

test('after the conversation runs an edict command, the band shows that Edict session\'s line, with the question and unfinished work to reveal', async ($, on) => {
  const sessions: string[] = []
  const brief = { runId: 'run_x', line: 'Edict｜等你回答（剛剛提出）｜未完成 1', state: '進行中', root: '沒有在途工作', eunuch: '剛剛檢查：沒有卡住的事',
    owner: true, questionLabel: '待答 4 題，第 1/2 頁，任選一題，例 A1: 答案', question: '甲或乙', questionAge: '剛剛', questionFile: 'C:/plans/mock.jpg', questionPage: 1, questionPages: 2,
    questionLines: ['Q1 甲或乙\r\n甲 保留原文\r\n乙 修改文字', '方案檔：C:/plans/mock.jpg', 'Q2 丙或丁', 'Q3 戊或己'], open: [{ id: 'REL-1', title: '發布', status: 'Blocked' }] }
  on('process.run', (_, e) => {
    const i = e.argv.indexOf('--session')
    if (i > 0) sessions.push(e.argv[i + 1] ?? '')
    return { value: { exitCode: 0, stdout: JSON.stringify(e.argv[i + 1] === 'claude:57e1' ? [e.argv.includes('--page') ? { ...brief, questionPage: 2, questionLines: ['Q4 庚或辛'] } : brief] : []), stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 'resumed-id' }))
  on('clock.every', () => ({ value: undefined }) as never)
  on('tool.call', () => ({ result: 'ok' }))
  await $.tool.call({ tool: 'Bash', command: 'node C:/x/scripts/edict.mjs context --session claude:57e1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(sessions.length > 0 && sessions.every(s => s === 'claude:57e1')).toBe(true)
  const ui = await $.ui.mount({ plugin: 'edict', component: 'AbovePrompt', surface: 'terminal',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, scroll: { offset: 0, bodyRows: 20 } } } as never)
  expect((await ui.find({ type: 'Text', text: /^Edict/ }))?.text).toBe('Edict｜進行中')
  expect((await ui.find({ type: 'Text', text: /等你回答/ }))?.text).toBe('等你回答（待答 4 題，第 1/2 頁，任選一題，例 A1: 答案，剛剛提出）')
  expect((await ui.find({ type: 'Text', text: /未完成/ }))?.text).toBe('▸ 未完成 1')
  // Folded: the question and the work titles are not drawn until a press.
  expect(await ui.find({ type: 'Text', text: /甲或乙/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /發布/ })).toBeUndefined()
  await ui.press({ key: 'open' })
  expect((await ui.find({ type: 'Text', text: /發布/ }))?.text).toContain('Blocked')
  expect((await ui.find({ type: 'Text', text: /未完成/ }))?.text).toBe('▾ 未完成 1')
  await ui.press({ key: 'question' })
  expect((await ui.find({ type: 'Text', text: /甲或乙/ }))?.text).toBe('Q1 甲或乙')
  expect((await ui.find({ type: 'Text', text: /保留原文/ }))?.text).toBe('甲 保留原文\n乙 修改文字')
  expect((await ui.find({ type: 'Text', text: /丙或丁/ }))?.text).toBe('Q2 丙或丁')
  await ui.press({ key: 'next' })
  expect((await ui.find({ type: 'Text', text: /Q4 庚或辛/ }))?.text).toBe('Q4 庚或辛')
  expect(await ui.find({ type: 'Text', text: /甲或乙/ })).toBeUndefined()
  await ui.press({ key: 'prev' })
  expect((await ui.find({ type: 'Text', text: /甲或乙/ }))?.text).toBe('Q1 甲或乙')
  expect((await ui.find({ type: 'Text', text: /方案檔/ }))?.text).toBe('方案檔：C:/plans/mock.jpg')
  expect(await ui.find({ type: 'Text', text: /發布/ })).toBeUndefined()
  await ui.unmount()
})

test('from the keyboard, Enter or a hotkey on a part pins its reveal open and a second press closes it', async ($, on) => {
  const brief = { runId: 'run_x', line: 'Edict｜等你回答（剛剛提出）｜未完成 1', state: '進行中', root: '沒有在途工作', eunuch: '剛剛檢查：沒有卡住的事',
    owner: true, question: '甲或乙', questionAge: '剛剛', open: [{ id: 'REL-1', title: '發布', status: 'Blocked' }] }
  const stored: unknown[] = []
  on('state.set', (_, e, next) => { if (JSON.stringify(e).includes('expanded')) stored.push((e as { value?: { value?: unknown } }).value?.value); return next(e) })
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify([brief]), stderr: '' } }) as never)
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('clock.every', () => ({ value: undefined }) as never)
  on('tool.call', () => ({ result: 'ok' }))
  await $.tool.call({ tool: 'Bash', command: 'node C:/x/scripts/edict.mjs context --session claude:57e1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  const ui = await $.ui.mount({ plugin: 'edict', component: 'AbovePrompt', surface: 'terminal',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, scroll: { offset: 0, bodyRows: 20 } } } as never)
  await ui.press({ key: 'open' })
  await ui.press({ key: 'open' })
  await ui.press({ key: 'question' })
  await ui.unmount()
  expect(JSON.stringify(stored)).toBe(JSON.stringify(['open', null, 'question']))
})

test('a shell variable an earlier version stored as the session is ignored, so a user message does not fail', async ($, on) => {
  const sessions: string[] = []
  // What beta.25 stored from `--session $s`.
  on('state.get', (_, e) => ({ value: (e as { key?: string }).key === 'target' ? { value: { shape: 'target-1', value: '$s' }, version: 1 } : { value: undefined, version: 0 } }) as never)
  on('process.run', (_, e) => {
    const i = e.argv.indexOf('--session')
    if (i > 0) sessions.push(e.argv[i + 1] ?? '')
    return { value: { exitCode: 0, stdout: '[]', stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 's1' }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: '繼續', asUser: true })
  expect(toasts).toEqual([])
  expect(sessions).toEqual(['claude:s1'])
})

test('a head or a watcher that ran an edict command with the root\'s session shows no box and leaves the rest alone', async ($, on) => {
  const brief = { runId: 'run_x', line: 'Edict｜你休息中，太監暫停提醒｜未完成 1', state: '進行中', root: '-', eunuch: '-', question: null, questionAge: null, open: [], owner: false }
  const calls: string[] = []
  on('process.run', (_, e) => {
    calls.push(e.argv.slice(2, 4).join(' '))
    return { value: { exitCode: 0, stdout: JSON.stringify([brief]), stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 'head' }))
  on('clock.every', () => ({ value: undefined }) as never)
  on('tool.call', () => ({ result: 'ok' }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.tool.call({ tool: 'Bash', command: 'node C:/x/scripts/edict.mjs sync --session claude:57e1 --run run_x' })
  await new Promise(resolve => setTimeout(resolve, 10))
  await $.prompt.submit({ text: '繼續', asUser: true })
  expect(toasts).toEqual([])
  expect(calls.every(c => c === 'board --brief')).toBe(true)
  const ui = await $.ui.mount({ plugin: 'edict', component: 'AbovePrompt', surface: 'terminal',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, scroll: { offset: 0, bodyRows: 20 } } } as never)
  expect(await ui.find({ type: 'Text', text: /Edict/ })).toBeUndefined()
  await ui.unmount()
})

test('only explicit answers in the root conversation go to Edict', async ($, on) => {
  const brief = { runId: 'run_x', line: 'Edict｜等你回答（剛剛提出）｜未完成 1', state: '進行中', root: '-', eunuch: '-', owner: true, question: '甲或乙', questionAge: '剛剛', open: [] }
  const calls: string[][] = []
  const received: string[] = []
  on('process.run', (_, e) => {
    calls.push(e.argv.slice(2))
    if (e.argv[3] === 'receive') received.push(String(e.init?.env?.EDICT_INCOMING_TEXT))
    const out = e.argv[2] === 'board' ? [brief] : e.argv[3] === 'receive' ? { id: 'R12', pending: 1 } : e.argv[3] === 'list' ? { resting: null, userQuestion: { question: '甲或乙', number: 1 } } : { number: 1, question: '甲或乙', answer: '甲', next: { question: '丙或丁', number: 2 }, left: 1 }
    return { value: { exitCode: 0, stdout: JSON.stringify(out), stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 'root' }))
  on('clock.every', () => ({ value: undefined }) as never)
  on('tool.call', () => ({ result: 'ok' }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => { toasts.push(JSON.stringify(e)); return { value: undefined } })
  const seen: string[][] = []
  on('prompt.submit', (_, e) => { seen.push([...(e.context ?? [])].map(String)); return { text: e.text } })
  await $.tool.call({ tool: 'Bash', command: 'node C:/x/scripts/edict.mjs sync --session claude:57e1 --run run_x' })
  await new Promise(resolve => setTimeout(resolve, 10))
  await $.prompt.submit({ text: 'You have 1 orchestration message. Run orca orchestration check', asUser: true })
  expect(seen.at(-1)?.some(note=>note.includes('不回覆使用者'))).toBe(true)
  expect(received).toEqual([])
  await $.prompt.submit({ text: '甲', asUser: true })
  await $.prompt.submit({ text: 'You have 1 orchestration message. Run orca orchestration check\n為什麼？', asUser: true })
  expect(calls.some(c => c[1] === 'answer')).toBe(false)
  await $.prompt.submit({ text: ' A1: 甲 ', asUser: true })
  expect(received).toEqual(['甲', '為什麼？', ' A1: 甲 '])
  expect(calls.find(c => c[1] === 'answer')).toEqual(['remind', 'answer', '--session', 'claude:57e1', '--run', 'run_x', '--user-quote', 'A1: 甲'])
  expect(seen.at(-1)?.some(note => note.includes('已自動記錄 Q1') && note.includes('甲或乙') && note.includes('下一題 Q2') && !note.includes('A2: 答案') && note.includes('丙或丁') && note.includes('不等其他題'))).toBe(true)
  expect(toasts.some(t => t.includes('已記錄 Q1 的回答'))).toBe(true)
  await new Promise(resolve => setTimeout(resolve, 10))
})

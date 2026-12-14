import { expect, test } from 'claude-code/testing'

import { isOrcaWake, sessionOf } from './register'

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

test('after the conversation runs an edict command, its status line shows that Edict session, not the Claude id', async ($, on) => {
  const sessions: string[] = []
  const shown: (string | undefined)[] = []
  on('process.run', (_, e) => {
    const i = e.argv.indexOf('--session')
    if (i > 0) sessions.push(e.argv[i + 1] ?? '')
    const known = e.argv[i + 1] === 'claude:57e1'
    return { value: { exitCode: 0, stdout: known ? '[{"runId":"run_x","line":"Edict｜等你回答（剛剛提出）｜未完成 3","question":"甲或乙"}]' : '[]', stderr: '' } }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/skills/edict' } }))
  on('session.id', () => ({ value: 'resumed-id' }))
  on('ui.status', (_, e) => { shown.push(e.text); return { value: undefined } })
  on('clock.every', () => ({ value: { cancel: () => {} } }))
  on('tool.call', () => ({ result: 'ok' }))
  await $.tool.call({ tool: 'Bash', command: 'node C:/x/scripts/edict.mjs context --session claude:57e1' })
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(sessions.length > 0 && sessions.every(s => s === 'claude:57e1')).toBe(true)
  expect(shown.at(-1)).toBe('Edict｜等你回答（剛剛提出）｜未完成 3')
})

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { EdictView } from '../types'

// Claude Code loads this folder as a plugin because the Edict skill is linked into ~/.claude/skills; it runs in every
// conversation, so it stays quiet (one status check per user message, no polling) unless Edict is active here.
const PANE = 'edict-panel'

const target = atom({ plugin: 'edict', key: 'target' } as const, null, { shape: 'target-1' })
const view = atom({ plugin: 'edict', key: 'view' } as const, null, { shape: 'view-1' })

// Board text: header lines come before the first table; work items are the 4-column table rows.
export function parseBoard(text: string): Pick<EdictView, 'header' | 'items'> {
  const lines = text.split(/\r?\n/)
  const first = lines.findIndex(line => line.startsWith('|'))
  const header = (first < 0 ? lines : lines.slice(0, first)).filter(line => line.trim())
  const items = lines
    .filter(line => line.startsWith('|') && !line.startsWith('|-'))
    .map(line => line.split('|').slice(1, -1).map(cell => cell.trim()))
    .filter(cells => cells.length === 4 && /^W-/.test(cells[0] ?? ''))
    .map(([id = '', title = '', status = '']) => ({ id, title, status }))
  return { header, items }
}

let edictHome = ''
let polling = false

async function edict($: EngineInterface, args: string[]) {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
  const ran = await $.process.run(['node', `${root}/scripts/edict.mjs`, ...args], { env: edictHome ? { EDICT_HOME: edictHome } : {} })
  if (ran.exitCode !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `exit ${ran.exitCode}`)
  return ran.stdout
}

async function status($: EngineInterface, session: string): Promise<{ active?: boolean; runId?: string | null }> {
  return JSON.parse(await edict($, ['status', '--session', session]))
}

// Polls only once this conversation (or the one /edict-panel names) has an active Run.
function startPolling($: EngineInterface) {
  if (polling) return
  polling = true
  $.clock.every(30_000, () => refresh($))
}

async function refresh($: EngineInterface) {
  const session = (await read($, target)) ?? `claude:${await $.session.id()}`
  const at = new Date().toLocaleTimeString()
  try {
    const state = await status($, session)
    if (!state.active || !state.runId) {
      await update($, view, () => ({ at, runId: null, header: [], items: [], error: `${session} 沒有啟用中的 Edict Run；用 /edict-panel <session> 指定太子的對話` }))
      return
    }
    startPolling($)
    const board = parseBoard(await edict($, ['board', '--session', session, '--run', state.runId]))
    await update($, view, () => ({ at, runId: state.runId ?? null, ...board, error: null }))
  } catch (err) {
    await update($, view, () => ({ at, runId: null, header: [], items: [], error: String((err as Error).message ?? err) }))
  }
}

// Orca wakes the coordinator by typing this line into its terminal; it is not the user speaking.
export const isOrcaWake = (text: string) => /^\s*You have \d+ orchestration messages?\b/.test(text)

// The user wrote while this conversation's Run rests: end the rest in code instead of trusting the root to remember.
async function releaseRest($: EngineInterface): Promise<string | null> {
  const session = `claude:${await $.session.id()}`
  const state = await status($, session)
  if (!state.active || !state.runId) return null
  startPolling($)
  const run = ['--session', session, '--run', state.runId]
  if (!JSON.parse(await edict($, ['remind', 'list', ...run])).resting) return null
  const back = JSON.parse(await edict($, ['remind', 'back', ...run]))
  return back.released ? `[edict] 使用者傳了訊息，已自動執行 edict remind back（Run ${state.runId}）：休息模式已解除，不必再執行。回覆第一行寫「已解除休息模式，太監恢復提醒」，再處理這則訊息。` : null
}

export const register: Register = (on, options) => {
  edictHome = typeof options.edictHome === 'string' ? options.edictHome : ''

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || isOrcaWake(e.text)) return next(e)
    let note: string | null = null
    try { note = await releaseRest($) } catch (err) { $.ui.toast(`edict：解除休息失敗：${(err as Error).message}`) }
    if (!note) return next(e)
    $.ui.toast('已解除 Edict 休息模式')
    void refresh($)
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'edict-panel', description: 'Show an Edict Run in a pane: /edict-panel [session]' })
    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'edict-panel' }, async ($, e) => {
    const session = e.args.trim()
    if (session) await update($, target, () => session)
    await refresh($)
    await $.ui.open({ id: PANE, title: 'Edict' })
    return { text: `Edict pane opened${session ? ` for ${session}` : ''}.` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const shown = await read($, view)
    if (!shown) return <Text dimColor>讀取中…</Text>
    const open = shown.items.filter(item => item.status !== 'Done')

    return (
      <Box flexDirection="column">
        <Text dimColor>更新於 {shown.at}{polling ? '（每 30 秒）' : ''}</Text>
        {shown.error && <Text color="red" wrap="wrap">{shown.error}</Text>}
        {shown.header.map(line => (
          <Text bold={line.startsWith('待使用者回答')} wrap="wrap">{line}</Text>
        ))}
        {shown.runId && <Text bold>未完成工作（{open.length}）</Text>}
        {open.map(item => (
          <Text wrap="truncate-end">{item.status.padEnd(7)} {item.id} {item.title}</Text>
        ))}
      </Box>
    )
  })
}

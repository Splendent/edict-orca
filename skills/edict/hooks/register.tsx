import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Brief } from '../types'

// Claude Code loads this folder as a plugin because the Edict skill is linked into ~/.claude/skills; it runs in every
// conversation, so it stays quiet (one check per user message, no polling) unless Edict is active here.

// The Edict session this conversation uses. It is not the Claude conversation id after a handoff or a resume, so it is
// read from the --session of the edict commands the conversation runs, or set with /edict-status <session>.
const target = atom({ plugin: 'edict', key: 'target' } as const, null, { shape: 'target-1' })
// What the band above the prompt draws; null hides it.
const shown = atom({ plugin: 'edict', key: 'brief' } as const, null, { shape: 'brief-1' })
// Which reveal a press (Enter, a hotkey or a click) keeps open; pointing at a part reveals it without a press.
const expanded = atom({ plugin: 'edict', key: 'expanded' } as const, null, { shape: 'expanded-1' })

// The --session of an edict CLI command (node .../edict.mjs <cmd> --session <id>), or null for any other command.
export function sessionOf(command: string): string | null {
  return /\bedict\.mjs\b[^\n]*?--session[ =]["']?([^\s"';|]+)/.exec(command)?.[1] ?? null
}

let edictHome = ''
let polling = false

async function edict($: EngineInterface, args: string[]) {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
  const ran = await $.process.run(['node', `${root}/scripts/edict.mjs`, ...args], { env: edictHome ? { EDICT_HOME: edictHome } : {} })
  if (ran.exitCode !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `exit ${ran.exitCode}`)
  return ran.stdout
}

async function sessionOfThis($: EngineInterface) {
  return (await read($, target)) ?? `claude:${await $.session.id()}`
}

// The conversation's current Run in one line with its question and unfinished work, computed by Edict; null when the
// conversation has no active Run.
async function brief($: EngineInterface, session: string): Promise<Brief | null> {
  return (JSON.parse(await edict($, ['board', '--brief', '--session', session])) as Brief[])[0] ?? null
}

// Polls only once this conversation has an active Run.
function startPolling($: EngineInterface) {
  if (polling) return
  polling = true
  $.clock.every(30_000, () => refresh($))
}

// Updates the band above the prompt and returns the text for /edict-status; an inactive conversation gets no band.
async function refresh($: EngineInterface): Promise<string> {
  const session = await sessionOfThis($)
  try {
    const now = await brief($, session)
    await update($, shown, () => now)
    if (!now) return `${session} 沒有啟用中的 Edict Run`
    startPolling($)
    return [now.line, ...(now.question ? [`待你回答：${now.question}`] : []), ...now.open.map(item => `${item.status} ${item.id} ${item.title}`)].join('\n')
  } catch (err) {
    const line = `Edict：讀取狀態失敗：${String((err as Error).message ?? err)}`
    await update($, shown, () => ({ runId: '', line, question: null, open: [] }))
    return line
  }
}

// Orca wakes the coordinator by typing this line into its terminal; it is not the user speaking.
export const isOrcaWake = (text: string) => /^\s*You have \d+ orchestration messages?\b/.test(text)

// The user wrote while this conversation's Run rests: end the rest in code instead of trusting the root to remember.
async function releaseRest($: EngineInterface): Promise<string | null> {
  const session = await sessionOfThis($)
  const state = await brief($, session)
  if (!state) return null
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

  // Learn this conversation's Edict session from the edict commands it runs.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    const command = (e.tool === 'Bash' || e.tool === 'PowerShell') ? e.command : ''
    const session = sessionOf(command)
    if (session && ran.deny === undefined && ran.isError !== true && session !== (await read($, target))) {
      await update($, target, () => session)
      void refresh($)
    }
    return ran
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'edict-status', description: 'Show this conversation\'s Edict Run in the status line: /edict-status [session]' })
    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'edict-status' }, async ($, e) => {
    const session = e.args.trim().replace(/[。，.,]+$/, '')
    if (session) await update($, target, () => session)
    return { text: await refresh($) }
  })

  // One line above the prompt. Its two parts are Buttons: pointing at one reveals what it summarizes (the open
  // question, the unfinished work); a press keeps it open (ctrl+x tab focuses the band, then Enter, q or o).
  // Reveals sit above the line so the line itself stays under the pointer.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const now = await read($, shown)
    if (!now || e.props.hasSurvey) return next(e)
    const open = await read($, expanded)
    const { Box, Button, Text } = $.ui.resolve(e)
    const parts = now.line.split('｜')
    const count = parts.length > 1 ? parts.pop() ?? '' : ''
    const toggle = (what: 'question' | 'open') => update($, expanded, current => (current === what ? null : what))
    const reveal = (what: 'question' | 'open') => open === what ? {} : { display: 'none' as const, hover: { scope: `edict-${what}`, display: 'flex' as const } }
    return (
      <Box flexDirection="column">
        {now.question && (
          <Box {...reveal('question')}>
            <Text wrap="wrap">待你回答：{now.question}</Text>
          </Box>
        )}
        {now.open.length > 0 && (
          <Box flexDirection="column" {...reveal('open')}>
            {now.open.map(item => <Text wrap="truncate-end">{item.status.padEnd(8)}{item.id}  {item.title}</Text>)}
          </Box>
        )}
        <Box flexDirection="row">
          <Box hover={{ scope: 'edict-question' }}>
            {now.question
              ? <Button key="question" plain hotkey="q" label="問題" onPress={() => toggle('question')}><Text underline>{parts.join('｜')}</Text></Button>
              : <Text>{parts.join('｜')}</Text>}
          </Box>
          {count && <Text>｜</Text>}
          {count && (
            <Box hover={{ scope: 'edict-open' }}>
              {now.open.length > 0
                ? <Button key="open" plain hotkey="o" label="未完成工作" onPress={() => toggle('open')}><Text underline>{count}</Text></Button>
                : <Text>{count}</Text>}
            </Box>
          )}
        </Box>
      </Box>
    )
  })
}

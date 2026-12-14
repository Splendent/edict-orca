import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

// Claude Code loads this folder as a plugin because the Edict skill is linked into ~/.claude/skills; it runs in every
// conversation, so it stays quiet (one check per user message, no polling) unless Edict is active here.

// The Edict session this conversation uses. It is not the Claude conversation id after a handoff or a resume, so it is
// read from the --session of the edict commands the conversation runs, or set with /edict-status <session>.
const target = atom({ plugin: 'edict', key: 'target' } as const, null, { shape: 'target-1' })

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

type Brief = { runId: string; line: string; question: string | null }

// The conversation's current Run in one line, computed by Edict; null when the conversation has no active Run.
async function brief($: EngineInterface, session: string): Promise<Brief | null> {
  return (JSON.parse(await edict($, ['board', '--brief', '--session', session])) as Brief[])[0] ?? null
}

// Polls only once this conversation has an active Run.
function startPolling($: EngineInterface) {
  if (polling) return
  polling = true
  $.clock.every(30_000, () => refresh($))
}

// Updates the status line and returns the text for /edict-status; an inactive conversation gets no status line.
async function refresh($: EngineInterface): Promise<string> {
  const session = await sessionOfThis($)
  try {
    const now = await brief($, session)
    if (!now) {
      $.ui.status(undefined)
      return `${session} 沒有啟用中的 Edict Run`
    }
    startPolling($)
    $.ui.status(now.line)
    return now.question ? `${now.line}\n待你回答：${now.question}` : now.line
  } catch (err) {
    const line = `Edict：讀取狀態失敗：${String((err as Error).message ?? err)}`
    $.ui.status(line)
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
}

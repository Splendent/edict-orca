import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Brief } from '../types'

// Claude Code loads this folder as a plugin because the Edict skill is linked into ~/.claude/skills; it runs in every
// conversation, so it stays quiet (one check per user message, no polling) unless Edict is active here.

// The Edict session this conversation uses. It is not the Claude conversation id after a handoff or a resume, so it is
// read from the --session of the edict commands the conversation runs, or set with /edict-status <session>.
const target = atom({ plugin: 'edict', key: 'target' } as const, null, { shape: 'target-1' })
// What the band above the prompt draws; null hides it.
const shown = atom({ plugin: 'edict', key: 'brief' } as const, null, { shape: 'brief-2' })
// Which reveal a press (Enter, a hotkey or a click) keeps open; pointing at a part reveals it without a press.
const expanded = atom({ plugin: 'edict', key: 'expanded' } as const, null, { shape: 'expanded-1' })

// The --session of an edict CLI command (node .../edict.mjs <cmd> --session <id>), or null for any other command.
// Only a literal Edict session id counts: a shell variable ($s, $env:X, %S%) or a placeholder (<ID>) is not the
// session, and taking it would make every later refresh fail.
const SESSION = /^(?:codex|claude|cursor|conversation):[\w.:-]{1,200}$/
export function sessionOf(command: string): string | null {
  return /\bedict\.mjs\b[^\n]*?--session[ =]["']?((?:codex|claude|cursor|conversation):[\w.:-]{1,200})(?=["'\s;|]|$)/.exec(command)?.[1] ?? null
}

let edictHome = ''
let polling = false

async function edict($: EngineInterface, args: string[]) {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
  const ran = await $.process.run(['node', `${root}/scripts/edict.mjs`, ...args], { env: edictHome ? { EDICT_HOME: edictHome } : {} })
  if (ran.exitCode !== 0) throw new Error((ran.stderr || ran.stdout).trim() || `exit ${ran.exitCode}`)
  return ran.stdout
}

// A value an earlier version stored from a shell variable ($s) is not a session id and is ignored.
async function sessionOfThis($: EngineInterface) {
  const stored = await read($, target)
  return stored && SESSION.test(stored) ? stored : `claude:${await $.session.id()}`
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
    const at = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    await update($, shown, () => (now ? { ...now, at, error: null } : null))
    if (!now) return `${session} 沒有啟用中的 Edict Run`
    startPolling($)
    return [now.line, ...(now.question ? [`待你回答：${now.question}`] : []), ...now.open.map(item => `${item.status} ${item.id} ${item.title}`)].join('\n')
  } catch (err) {
    const line = `Edict：讀取狀態失敗：${String((err as Error).message ?? err)}`
    await update($, shown, current => current && { ...current, error: line })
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
  let back: { released?: boolean }
  try { back = JSON.parse(await edict($, ['remind', 'back', ...run])) } catch (err) {
    // A conversation that only watches the Run (it ran an edict command with the root's session) is not the root:
    // its user is not talking to the root, so the rest stays and there is nothing to report.
    // Edict refuses it as an outsider (no member binding) or as a member that is not the root.
    if (/原生呼叫者沒有有效團隊成員綁定|只有目前協調此 Run 的對話/.test((err as Error).message)) return null
    throw err
  }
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
    // Learning the session must never change the tool call's own result.
    try {
      if (session && ran.deny === undefined && ran.isError !== true && session !== (await read($, target))) {
        await update($, target, () => session)
        void refresh($)
      }
    } catch { /* the band keeps its previous session */ }
    return ran
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'edict-status', description: 'Refresh the Edict box above the prompt and print it: /edict-status [session]' })
    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'edict-status' }, async ($, e) => {
    const session = e.args.trim().replace(/[。，.,]+$/, '')
    if (session) await update($, target, () => session)
    return { text: await refresh($) }
  })

  // A framed box above the prompt: the Run's state and what the root is doing (or that it waits for the user) at a
  // glance; the open question and the unfinished work stay folded until a press (a click, or ctrl+x tab then Enter).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const now = await read($, shown)
    if (!now || e.props.hasSurvey) return next(e)
    const open = await read($, expanded)
    const { Box, Button, Text } = $.ui.resolve(e)
    const toggle = (what: 'question' | 'open') => update($, expanded, current => (current === what ? null : what))
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>Edict｜{now.state}</Text>
          <Text dimColor>{now.at} 更新</Text>
        </Box>
        {now.question
          ? <Text color="yellow" bold wrap="truncate-end">等你回答（{now.questionAge}提出）</Text>
          : <Text wrap="truncate-end">太子：{now.root}</Text>}
        {now.error && <Text color="red" wrap="truncate-end">{now.error}</Text>}
        <Box flexDirection="row" gap={3}>
          {now.question && (
            <Button key="question" plain hotkey="q" label="問題" onPress={() => toggle('question')}>
              <Text>{open === 'question' ? '▾' : '▸'} 問題</Text>
            </Button>
          )}
          <Button key="open" plain hotkey="o" label="未完成工作" onPress={() => toggle('open')}>
            <Text>{open === 'open' ? '▾' : '▸'} 未完成 {now.open.length}</Text>
          </Button>
        </Box>
        {open === 'question' && now.question && (
          <Box flexDirection="column" marginTop={1}>
            <Text wrap="wrap">{now.question}</Text>
            {now.questionFile && <Text wrap="wrap"><Text dimColor>方案檔：</Text>{now.questionFile}</Text>}
            <Text dimColor>（{now.questionAge}提出；在輸入框回覆太子）</Text>
          </Box>
        )}
        {open === 'open' && now.open.map(item => (
          <Text wrap="truncate-end"><Text dimColor>{item.status}</Text> {item.title}</Text>
        ))}
      </Box>
    )
  })
}

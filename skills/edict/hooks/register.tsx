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
    const found = await brief($, session)
    // Only the root's conversation shows the box; a head or a watcher that ran an edict command with its session does not.
    const now = found?.owner ? found : null
    const at = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    await update($, shown, () => (now ? { ...now, at, error: null } : null))
    if (!found) return `${session} 沒有啟用中的 Edict Run`
    if (!now) return `${found.runId} 由其他對話（太子）協調；方框只顯示在太子的對話`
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

// The question a reply leaves the user with: its last paragraph, when that ends in a question mark (closing quotes or
// brackets may follow). shortcut: a question asked earlier in the reply and followed by more text is not caught.
export function lastQuestion(reply: string): string | null {
  const last = reply.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean).at(-1) ?? ''
  return /[？?][」』）)"'*\s]*$/.test(last) ? last.slice(0, 4000) : null
}

// The root asked the user something in its reply without remind ask: register it, so the box shows it and the user's
// answer is recorded against it.
async function askedInReply($: EngineInterface, reply: string): Promise<void> {
  const question = lastQuestion(reply)
  if (!question) return
  const session = await sessionOfThis($)
  const state = await brief($, session)
  if (!state?.owner) return
  const run = ['--session', session, '--run', state.runId]
  if (JSON.parse(await edict($, ['remind', 'list', ...run])).userQuestion) return
  await edict($, ['remind', 'ask', ...run, '--text', question])
  await refresh($)
}

// The user's own message in the root's conversation ends the rest and answers the open question, so neither waits on the
// root remembering a command. Returns the toasts and the notes the root reads with the message.
async function userSpoke($: EngineInterface, text: string): Promise<{ toasts: string[]; notes: string[] }> {
  const said = { toasts: [] as string[], notes: [] as string[] }
  const session = await sessionOfThis($)
  const state = await brief($, session)
  // Only the root's user: a head or a watcher that ran an edict command with its session is not talking to the root,
  // and Edict refuses remind back and remind answer there.
  if (!state?.owner) return said
  startPolling($)
  const run = ['--session', session, '--run', state.runId]
  const now = JSON.parse(await edict($, ['remind', 'list', ...run]))
  if (now.resting && JSON.parse(await edict($, ['remind', 'back', ...run])).released) {
    said.toasts.push('已解除 Edict 休息模式')
    said.notes.push(`[edict] 使用者傳了訊息，已自動執行 edict remind back（Run ${state.runId}）：休息模式已解除，不必再執行。回覆第一行寫「已解除休息模式，太監恢復提醒」，再處理這則訊息。`)
  }
  if (now.userQuestion && text.trim()) {
    const answered = JSON.parse(await edict($, ['remind', 'answer', ...run, '--user-quote', text.trim()]))
    const next = answered.next as { question: string; number?: number } | null
    said.toasts.push(next ? `已記為第 ${now.userQuestion.number || 1} 題的回答，方框換到下一題` : '已把這則訊息記為 Edict 問題的回答')
    said.notes.push(`[edict] 使用者這則訊息已自動記為這一題的回答（edict remind answer，不必再執行）：「${now.userQuestion.question}」。依這個回答立刻推進已決定的部分，不等其他題。${next
      ? `還有 ${answered.left} 題待答；這次回覆只問下一題，不列出其他題：「${next.question}」。這則訊息也回答了下一題時，再執行一次 edict remind answer --user-quote <原話>。`
      : '待答問題已全部回答。'}這則訊息不是在回答這一題（例如反問或講別的事）時，執行 edict remind reopen 撤回，這一題會回到第一位。`)
  }
  return said
}

export const register: Register = (on, options) => {
  edictHome = typeof options.edictHome === 'string' ? options.edictHome : ''

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || isOrcaWake(e.text)) return next(e)
    let said = { toasts: [] as string[], notes: [] as string[] }
    try { said = await userSpoke($, e.text) } catch (err) { $.ui.toast(`edict：${(err as Error).message}`) }
    if (!said.notes.length) return next(e)
    $.ui.toast(said.toasts.join('；'))
    void refresh($)
    return next({ ...e, context: [...(e.context ?? []), ...said.notes] })
  })

  // A main-loop reply that ends by asking the user something gets that question registered (subagents' runs do not).
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.reason === 'answer' && e.agentId === undefined) void askedInReply($, e.answer).catch(() => { /* the box stays as it was */ })
    return done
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

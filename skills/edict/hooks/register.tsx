import { toolResult } from './output.js'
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
  return /\bedict(?:\.mjs|\.cmd)?["']?\s+[^\n]*?--session[ =]["']?((?:codex|claude|cursor|conversation):[\w.:-]{1,200})(?=["'\s;|]|$)/.exec(command)?.[1] ?? null
}

let edictHome = ''
let polling = false
let activeHere = false
const coordinatorTool = 'mcp__edict__coordinate'

async function coordinator($: EngineInterface, session: string, request?: string) {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT
  const ran = await $.process.run(['node', `${root}/scripts/coordinate.mjs`, session, ...(request ? [request] : [])],
    { env: edictHome ? { EDICT_HOME: edictHome } : {} })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || 'Edict 無法確認身分')
  return ran.stdout.trim()
}

async function edict($: EngineInterface, args: string[], incoming?: string) {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT ?? ''
  const env: Record<string, string> = edictHome ? { EDICT_HOME: edictHome } : {}
  if (incoming) env.EDICT_INCOMING_TEXT = incoming.length > 8000 ? incoming.slice(0, 8000) + '…（已截短）' : incoming
  const ran = await $.process.run(['node', `${root}/scripts/edict.mjs`, ...args], { env })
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
async function brief($: EngineInterface, session: string, page = 1): Promise<Brief | null> {
  const args = ['board', '--brief', '--session', session]
  if (page > 1) args.push('--page', String(page))
  const state = (JSON.parse(await edict($, args)) as Brief[])[0] ?? null
  activeHere = !!state
  return state
}

// Polls only once this conversation has an active Run.
function startPolling($: EngineInterface) {
  if (polling) return
  polling = true
  $.clock.every(30_000, () => refresh($))
}

// Updates the band above the prompt and returns the text for /edict-status; an inactive conversation gets no band.
async function refresh($: EngineInterface, page?: number): Promise<string> {
  const session = await sessionOfThis($)
  try {
    const found = await brief($, session, page ?? (await read($, shown))?.questionPage)
    // Only the root's conversation shows the box; a head or a watcher that ran an edict command with its session does not.
    const now = found?.owner ? found : null
    const at = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    await update($, shown, () => (now ? { ...now, at, error: null } : null))
    if (!found) return `${session} 沒有啟用中的 Edict Run`
    if (!now) return `${found.runId} 由其他對話（太子）協調；方框只顯示在太子的對話`
    startPolling($)
    return [now.line, ...questionLines(now), ...now.open.map(item => `${item.status} ${item.id} ${item.title}`)].join('\n')
  } catch (err) {
    const line = `Edict：讀取狀態失敗：${String((err as Error).message ?? err)}`
    await update($, shown, current => current && { ...current, error: line })
    return line
  }
}

// A running plugin may still hold a brief from before questionLines was added.
function questionLines(now: Brief) {
  return now.questionLines ?? (now.question ? [now.question, ...(now.questionFile ? [`方案檔：${now.questionFile}`] : [])] : [])
}

// Orca wakes the coordinator by typing this line into its terminal; it is not the user speaking.
const withoutWake = (text: string) => text.replace(/^[ \t]*You have \d+ (?:new )?orchestration messages?[.!]?(?: Run \x60?orca orchestration check(?: --run [\w-]+)?(?: --terminal [\w-]+)?\x60?\.?)?[ \t]*(?:\r?\n|$)/gm, '')
export const isOrcaWake = (text: string) => !!text.trim() && !withoutWake(text).trim()

// Any human message ends rest. Only explicit answer attempts go to the Run for validation.
async function userSpoke($: EngineInterface, text: string): Promise<{ toasts: string[]; notes: string[] }> {
  const said = { toasts: [] as string[], notes: [] as string[] }
  const session = await sessionOfThis($)
  const state = await brief($, session)
  // Only the root's user: a head or a watcher that ran an edict command with its session is not talking to the root,
  // and Edict refuses remind back and remind answer there.
  if (!state?.owner) return said
  startPolling($)
  const run = ['--session', session, '--run', state.runId]
  const answer = /^[Aa]\d+[:：]/.test(text.trim())
  const now = !text.trim()
    ? JSON.parse(await edict($, ['remind', 'list', ...run]))
    : JSON.parse(await edict($, ['remind', 'receive', ...run], text))
  if (now?.id && !answer) said.notes.push(`[edict] 已收件 ${now.id}，共 ${now.pending} 則待核對。部分處理用 remind link，整則都有去向才用 remind resolve。以 remind requests 查漏。`)
  if (now.resting && JSON.parse(await edict($, ['remind', 'back', ...run])).released) {
    said.toasts.push('已解除 Edict 休息模式')
    said.notes.push(`[edict] 使用者傳了訊息，已自動執行 edict remind back（Run ${state.runId}）：休息模式已解除，不必再執行。回覆第一行寫「已解除休息模式，太監恢復提醒」，再處理這則訊息。`)
  }
  if (answer) {
    try {
      const answered = JSON.parse(await edict($, ['remind', 'answer', ...run, '--user-quote', text.trim()]))
      if (answered.pendingRequest) said.notes.push(`[edict] ${answered.pendingRequest} 另有內容待核對。用 remind requests 逐項處理。`)
      if (answered.deferred) {
        said.toasts.push(`Q${answered.number} 已暫緩，保留原題`)
        return said
      }
      if (answered.discussion) {
        said.toasts.push(`Q${answered.number} 已記入討論`)
        said.notes.push(`[edict] Q${answered.number} 仍待太子回覆。已記入討論，請用 remind reply 回應原題，不可當成決定。`)
        return said
      }
      const next = answered.next
      said.toasts.push(`已記錄 Q${answered.number} 的回答`)
      said.notes.push(`[edict] 已自動記錄 Q${answered.number}「${answered.question}」的回答，不必再執行 remind answer。依這個回答立刻推進已決定的部分，不等其他題。${next
        ? `還有 ${answered.left} 題，下一題 Q${next.number}「${next.question}」。依看板核對待處理人及回覆方式。`
        : '待答問題已全部回答。'}`)
    } catch (err) {
      if (now?.id) said.notes.push(`[edict] 題號回答未套用，先用 remind requests 核對 ${now.id}，優先處理停止指令。`)
      $.ui.toast(`edict：${(err as Error).message}`)
    }
  }
  return said
}

export const register: Register = (on, options) => {
  edictHome = typeof options.edictHome === 'string' ? options.edictHome : ''

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || isOrcaWake(e.text)) return next(e)
    let said = { toasts: [] as string[], notes: [] as string[] }
    try { said = await userSpoke($, withoutWake(e.text)) } catch (err) { $.ui.toast(`edict：${(err as Error).message}`) }
    if (!said.notes.length) return next(e)
    if (said.toasts.length) $.ui.toast(said.toasts.join('；'))
    void refresh($)
    return next({ ...e, context: [...(e.context ?? []), ...said.notes] })
  })

  // Learn this conversation's Edict session from the edict commands it runs.
  on('tool.call', async ($, e, next) => {
    if (e.tool === coordinatorTool) {
      const { action, target, options, spec } = e as unknown as Record<string, unknown>
      try {
        const request = { action, target, options, spec }
        const response = await coordinator($, await sessionOfThis($), JSON.stringify(request))
        const result = toolResult(JSON.parse(response), request)
        if (action === 'off' || action === 'run open') void refresh($)
        return { result }
      } catch (error) { return { deny: String(error).slice(0,4096) } }
    }
    if ((activeHere || await read($, target)) && e.tool !== 'AskUserQuestion' && e.tool !== 'ToolSearch') {
      let role
      try { role = await coordinator($, await sessionOfThis($)) }
      catch (error) { return { deny: String(error).slice(0,4096) } }
      if (role === 'owner' && e.tool === 'Read') {
        const file = (e as unknown as {file_path:string}).file_path
        if (typeof file === 'string' && file.includes('media-preview')) {
          const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT
          const session = await sessionOfThis($)
          const check = (action:string) => $.process.run(['node', root+'/scripts/coordinate.mjs',session,action,file],
            { env: edictHome ? { EDICT_HOME: edictHome } : {} })
          if ((await check('--check-preview')).exitCode === 0) {
            const opened = await next(e)
            if (!opened.deny && !opened.isError) await check('--opened-preview')
            return opened
          }
        }
      }
      if (role === 'owner') return { deny: '太子請用 mcp__edict__coordinate。查證交翰林，實作交中書，收信使用 inbox。' }
      if (role !== 'inactive' && role !== 'worker') return { deny: 'Edict 未確認身分，請核對對話與 Orca 連線。' }
    }
    const ran = await next(e)
    const command = (e.tool === 'Bash' || e.tool === 'PowerShell') ? e.command : ''
    const session = sessionOf(command) ?? (/\bedict(?:\.mjs|\.cmd)?["']?\s+(?:init|handoff accept)\b/.test(command)
      ? /"session"\s*:\s*"((?:codex|claude|cursor|conversation):[\w.:-]{1,200})"/.exec(String(ran.result))?.[1] : null)
    // Learning the session must never change the tool call's own result.
    try {
      if (session && ran.deny === undefined && ran.isError !== true && session !== (await read($, target))) {
        await update($, target, () => session)
        void refresh($, 1)
      }
    } catch { /* the band keeps its previous session */ }
    return ran
  })

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'coordinate',
      description: 'Edict 太子專用。action 使用 Edict 子命令如 team ensure、team send、work add、work show、board、sync、control pause、off。target 是角色或成員，options 是不含 -- 的參數，spec 是原 JSON 物件。自動帶 session 和 run。inbox 收信，reply 回覆，長結果用 action=result、target=結果編號，options.field 指定欄位、page 指定頁碼。guide 讀 Edict 指引。',
      inputSchema: { type: 'object', properties: { action: { type: 'string' }, target: { type: 'string' },
        options: { type: 'object' }, spec: { type: 'object' } }, required: ['action'], additionalProperties: false },
    })
    await $.command.register({ name: 'edict-status', description: '查看 Edict 狀態與待答問題：/edict-status [頁碼或 session]' })
    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'edict-status' }, async ($, e) => {
    const session = e.args.trim().replace(/[。，.,]+$/, '')
    if (/^[1-9]\d*$/.test(session)) return { text: await refresh($, Number(session)) }
    if (session && !SESSION.test(session)) return { text: 'Edict 對話 ID 格式錯誤' }
    if (session && session !== await sessionOfThis($)) {
      const role = await coordinator($, await sessionOfThis($))
      if (role === 'owner' || role === 'unknown') return { text: '請先確認原對話已停用或完成交棒。' }
      await update($, target, () => session)
    }
    return { text: await refresh($, session ? 1 : undefined) }
  })

  // A framed box above the prompt: the Run's state and what the root is doing (or that it waits for the user) at a
  // glance; the open question and the unfinished work stay folded until a press (a click, or ctrl+x tab then Enter).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const now = await read($, shown)
    if (!now || e.props.hasSurvey) return next(e)
    const open = await read($, expanded)
    const { Box, Button, Text } = $.ui.resolve(e)
    const page = now.questionPage ?? 1
    const pages = now.questionPages ?? 1
    const toggle = (what: 'question' | 'open') => update($, expanded, current => (current === what ? null : what))
    return (
      <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold>Edict｜{now.state}</Text>
          <Text dimColor>{now.at} 更新</Text>
        </Box>
        {now.question
          ? <Text color="yellow" bold wrap="truncate-end">{now.questionSummary ?? ('等你回答（' + (now.questionLabel ? now.questionLabel + '，' : '') + now.questionAge + '提出）')}</Text>
          : <Text wrap="truncate-end">太子：{now.root}</Text>}
        {now.error && <Text color="red" wrap="truncate-end">{now.error}</Text>}
        {!!now.requestCount && <Text dimColor>待太子核對 {now.requestCount} 則訊息</Text>}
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
            {pages > 1 && (
              <Box flexDirection="row" gap={2}>
                {page > 1 && <Button key="prev" plain hotkey="p" label="上一頁" onPress={async () => { await refresh($, page - 1) }}><Text>上一頁</Text></Button>}
                <Text>第 {page}/{pages} 頁</Text>
                {page < pages && <Button key="next" plain hotkey="n" label="下一頁" onPress={async () => { await refresh($, page + 1) }}><Text>下一頁</Text></Button>}
              </Box>
            )}
            {questionLines(now).map((line, index) => {
              if (line.startsWith('方案檔：')) return <Text dimColor wrap="wrap">{line}</Text>
              const [title, ...body] = line.split(/\r?\n/)
              return (
                <Box flexDirection="column" marginTop={index ? 1 : 0}>
                  <Text bold color="cyan" wrap="wrap">{title}</Text>
                  {body.length > 0 && <Text wrap="wrap">{body.join('\n')}</Text>}
                </Box>
              )
            })}
          </Box>
        )}
        {open === 'open' && now.open.map(item => (
          <Text wrap="truncate-end"><Text dimColor>{item.status}</Text> {item.title}</Text>
        ))}
      </Box>
    )
  })
}

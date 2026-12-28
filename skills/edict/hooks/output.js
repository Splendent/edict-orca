// Both hosts receive Orca wake lines as prompts. Keep mixed human text intact.
export const withoutWake = text => text.replace(/^[ \t]*You have \d+ (?:new )?orchestration messages?[.!]?(?: Run \x60?orca orchestration check(?: --run [\w-]+)?(?: --terminal [\w-]+)?\x60?\.?)?[ \t]*(?:\r?\n|$)/gm, '')
export function intakeContext({ id, pending, partCount, review }, prompt) {
  const check = /原版|原文|來源|根據|報告|摘要|推測|查證|有寫|有說|誰說|設計依據|source|evidence/i.test(prompt)
    ? '先讀所指原文，引用支持說法的短句。分清原始事實、團隊建議與推測。查不到就明說，摘要不能證明原版內容。' : ''
  const parts = partCount > 1 ? '共 ' + partCount + ' 項，spec.coverage 逐項用 {part:1,link:"W-編號"} 或 {part:1,result:"處理結果"}。' : ''
  const grants = review ? '新增專案寫入前先 work check 查範圍。待答勿重送，核准後 work add 只填 authorization 即沿用原案。' +
    review.grants.map(g => g.id + (g.state === 'approved' ? '已授權' : '待答')).join('、') : ''
  return '[edict] 已收件 ' + id + '，共 ' + pending + ' 則待核對。' + check + grants + '派工前先用 remind requests 核對原話與 check。' + parts + '部分用 remind link，全數處理才用 remind resolve，仍有效的編號填 spec.keep。'
}
export const wakeContext = '[Edict 內部通知] 直接用 inbox 一次收齊並處理，不要先報進度。空信箱、就位、轉交、等待及例行審核直接結束，不回覆使用者。只有新成果、確實卡住或須本人決定才合併回報一次。使用者的原話與停止要求優先。'

// Keep large tool results in the calling process. Reading a page never repeats a command.
const limit = 4096
const snapshots = new Map()
let sequence = 0

function preview(value, level = 0) {
  if (typeof value === 'string') return value.length > 240 ? value.slice(0, 240) + '…' : value
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.length > 6 || level > 2 ? { count: value.length } : value.map(x => preview(x, level + 1))
  const keys = Object.keys(value)
  if (level > 2 || (level && keys.length > 35)) return { count: keys.length }
  return Object.fromEntries(keys.slice(0, 36).map(k => [k, preview(value[k], level + 1)]))
}

export function toolResult({scope, text}, {action, target, options = {}}) {
  if (action === 'result') {
    const saved = snapshots.get(target)
    if (!saved || saved.scope !== scope) throw Error('找不到本場結果，請先核對目前狀態，勿重送操作')
    let part = saved.text
    if (options.field) {
      let value = JSON.parse(part)
      for (const key of options.field.split('.')) {
        if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw Error('找不到指定欄位')
        value = value[key]
      }
      part = typeof value === 'string' ? value : JSON.stringify(value)
    }
    const page = Number(options.page ?? 1)
    if (!Number.isSafeInteger(page) || page < 1) throw Error('頁碼須為正整數')
    // Shift both boundaries together when a surrogate pair crosses a page.
    const pages = Math.ceil(part.length / 3000) || 1
    if (page > pages) throw Error('共 ' + pages + ' 頁')
    const edge = offset => /[\uDC00-\uDFFF]/.test(part[offset]) ? offset - 1 : offset
    return '[' + target + ' ' + page + '/' + pages + ']\n' + part.slice(edge((page - 1) * 3000), edge(page * 3000))
  }
  if (text.length <= limit) return text
  let summary = text
  try {
    const data = JSON.parse(text)
    text = JSON.stringify(data)
    if (text.length <= limit) return text
    if (action === 'work show' && data.items) {
      const {items, questions, pendingRework, decisions, operations, messages} = data
      summary = JSON.stringify(preview({items,questions,pendingRework,decisions,operations,messages,fields:Object.keys(data).join(',')}))
    } else summary = JSON.stringify(preview(data))
  } catch { /* Text guides and boards are already formatted. */ }
  const id = 'r' + Date.now().toString(36) + '-' + (++sequence)
  if (snapshots.size >= 6) snapshots.delete(snapshots.keys().next().value)
  snapshots.set(id, {scope, text})
  return '摘要，非全文。按需查 action=result target=' + id + ' options.field 可指定欄位如 items.0，options.page 從 1 起。勿重送原操作。\n' + summary.slice(0, 3800)
}

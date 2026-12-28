import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const types = { '.md':'text/plain', '.txt':'text/plain', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.webp':'image/webp', '.gif':'image/gif', '.mp4':'video/mp4', '.webm':'video/webm', '.pdf':'application/pdf' };
export const pendingQuestions = run => [run.userQuestion, ...(run.laterQuestions || [])].filter(Boolean);
export const version = q => q.revision || q.at;
const required = (ok, msg) => { if (!ok) throw new Error(msg); };
const nonempty = x => typeof x === 'string' && x.trim();
export const actions = {
  discussion: ['回覆','提問'],
  clarification: ['回覆','提問'],
  authorization: ['授權執行','不授權','回覆','提問'],
  question: ['回答','回覆','提問','要求修改','不採用','暫緩'],
  report: ['回覆','提問','要求補充','結束研究','暫緩'],
  proposal: ['採用','回覆','提問','要求修改','不採用','暫緩'],
  artifact: ['驗收通過','回覆','提問','退回重做','不採用','暫緩'],
  git: ['甲','乙','回覆','提問','暫緩']
};
const open = new Set(['回覆','提問','要求修改','要求補充','退回重做','暫緩']);
// Chat cannot grant permission. Structured decisions must match the current choices.
export function chatChange(q, answer) {
  const kind = q.gitJob ? 'git' : q.kind || 'question';
  const reply = { index:0, action:'回覆', text:answer };
  if (q.execution) required(!answer.startsWith('授權執行'), '請在審查頁確認執行範圍後授權');
  if (actions[kind].includes(answer) && (!open.has(answer) && answer !== '回答' || answer === '暫緩'))
    return { index:0, action:answer };
  if (kind === 'git') required(/[?？]/.test(answer), '請明確選擇甲（commit）或乙（留在本機）');
  if (kind !== 'question') return reply;
  if (/[?？]|(?:先別|先不|先停|暫停|請勿|還沒|再決定|討論|為什麼|嗎|如何|能否|可否|是否|先解釋|先說明|先了解)/.test(answer)) return reply;
  const options = q.brief?.options;
  if (options) {
    const ordinal = [...'甲乙丙丁戊己庚辛壬癸'].indexOf(answer);
    if (ordinal >= 0) {
      required(q.parts[0].version === 1 && options[ordinal], '選項已更新或不存在，請在審查頁核對選項與影響');
    } else if (!options.some(option => option.label === answer)) return reply;
  } else if (!/^(?:[甲乙丙丁戊己庚辛壬癸A-Z](?:\r?\n[\s\S]+)?|yes|no|好|不用|續修|同意|不同意|可以|不可以|確定|取消|決定[：:]\s*\S[\s\S]*)$/i.test(answer)) return reply;
  return { index:0, action:'回答', text:answer };
}
export function reviewType(file) {
  const ext = path.extname(file).toLowerCase();
  return types[ext] || (['.json','.log','.csv'].includes(ext) ? 'text/plain' : null);
}
export function attachment(file) {
  const type = /\.html?$/i.test(file) ? 'text/html' : reviewType(file);
  if (!type) return null;
  const real = fs.realpathSync(file), stat = fs.statSync(real);
  if (!stat.isFile()) return null;
  return { file:real, name:path.basename(file), type, size:stat.size, modified:stat.mtimeMs };
}
export function currentFile(a) {
  const now = attachment(a.file);
  return now?.file === a.file && now.size === a.size && now.modified === a.modified;
}
function files(paths) {
  required(Array.isArray(paths) && paths.length <= 20 && paths.every(nonempty), '附件需為最多 20 個檔案路徑');
  return paths.map(file => {
    const a = attachment(file);
    required(a, '附件只支援文字、Markdown、HTML、PDF、圖片、GIF、MP4 或 WebM');
    return a;
  });
}
const fixedOptions = {
  report: ['結束研究只記錄研究結果，不授權實作'],
  authorization: ['授權後可依下列範圍建立一次工作，不含提交或發布'],
  proposal: ['採用，確認方案內容，不授權實作','不採用，記錄否決','要求修改，等待新版'],
  artifact: ['驗收通過，記錄接受成果','退回重做，等待新版'],
  git: ['交工部 commit，建立提交工作','留在本機，不提交']
};

function briefFor(title, kind, spec) {
  required(nonempty(title) && !/[\r\n]/.test(title), '問題標題限一行，背景、方案與選項請放在 spec.brief');
  const { background, proposal, options } = spec ?? {};
  required(nonempty(background) && nonempty(proposal), '請提供 spec.brief.background（背景）、proposal（方案）');
  if (kind !== 'question') {
    required(options === undefined, '此類型使用固定選項，請移除 brief.options');
    return { background, proposal };
  }
  if (options === undefined) return { background, proposal };
  required(Array.isArray(options) && options.length >= 2 && options.length <= 10, 'brief.options 需要 2 至 10 個選項');
  const labels = new Set();
  const choices = Array.from(options, option => {
    required(nonempty(option?.label) && nonempty(option.effect) && !/[\r\n]/.test(option.label + option.effect), '每個選項都要有單行 label 與 effect');
    const label = option.label.trim();
    required(!labels.has(label), '選項名稱不可重複');
    labels.add(label);
    return { label, effect:option.effect.trim() };
  });
  return { background, proposal, options:choices };
}

export function displayBrief(q, kind) {
  if (q.gitJob) return { background:'門下已結案，仍需決定是否提交檔案。', proposal:'決定下列檔案的 Git 處理方式。', choices:fixedOptions.git };
  if (!q.brief) return;
  const {background, proposal, options} = q.brief;
  return {background, proposal, choices:options?.map(({label,effect})=>label+' · '+effect) ?? fixedOptions[kind] ?? []};
}

export function setupReview(q, spec = {}) {
  const kind = spec?.kind ?? 'question';
  required(Object.hasOwn(actions, kind) && kind !== 'git', '不支援此審查類型');
  if (kind === 'authorization') {
    required(q.execution && !spec.items, '授權限單一工作，請提供 execution');
  }
  q.brief = briefFor(q.question, kind, spec?.brief);
  const rows = spec?.items ?? [{ title:q.question }];
  required(Array.isArray(rows) && rows.length && rows.length <= 500, '審查需有 1 至 500 項');
  q.kind = kind;
  q.revision = randomUUID();
  q.parts = rows.map((row,i) => {
    required(nonempty(row?.title) && typeof (row.content ?? '') === 'string', '每項需有標題，內容需為文字');
    return { title:row.title, content:row.content ?? '', files:files(row.files ?? []), version:1, log:[] };
  });
  if (q.file) {
    const file = attachment(q.file);
    if (file) q.attachment = file;
  }
}
export function parts(q) {
  return q.parts ?? [{ title:q.question, content:'', files:[], version:1, log:[] }];
}
export function applyFeedback(run, q, request) {
  const { changes, revision } = request;
  required(revision === version(q), '題目已更新，請重新載入');
  required(Array.isArray(changes) && changes.length > 0 && changes.length <= parts(q).length, '請選擇要送出的項目');
  q.parts ??= parts(q);
  const seen = new Set(), kind = q.gitJob ? 'git' : q.kind || 'question';
  const at = new Date().toISOString(), lines = [];
  for (const { index, action, text = '' } of changes) {
    const row = q.parts[index];
    required(Number.isInteger(index) && row && !row.decision && !seen.has(index), '項目不存在、已決定或重複');
    seen.add(index);
    required(actions[kind].includes(action) && typeof text === 'string' && text.length <= 16000, '無效的動作或內容過長');
    if (['回答','回覆','提問','要求修改','要求補充','退回重做'].includes(action)) required(nonempty(text), '請填寫回覆內容');
    if (action === '授權執行') required(!text.trim(), '授權不能附帶條件，請先回覆討論');
    if (!open.has(action)) {
      required(!q.gitJob || !text.trim(), 'Git 決定只能選甲或乙，有疑問請直接回覆');
      required(!row.waiting, '尚待回覆或修訂，不能直接放行');
      required([...(q.attachment ? [q.attachment] : []), ...row.files].every(currentFile), '附件已變更，請先更新送審版本');
      row.decision = action === '回答' ? text.trim() : action + (text.trim() ? '：' + text.trim() : '');
    } else if (action !== '暫緩') {
      if (row.waiting !== '修訂') row.waiting = ['回覆','提問'].includes(action) ? '回覆' : '修訂';
    }
    row.log.push({ action, text:text.trim(), version:row.version, at });
    lines.push('第 ' + (index+1) + ' 項 v' + row.version + ' ' + action + (text.trim() ? '：' + text.trim() : ''));
  }
  q.revision = randomUUID();
  const complete = q.parts.every(row => row.decision);
  const entry = { id:randomUUID(), number:q.number || 1, at, lines, complete };
  (run.feedback ??= []).push(entry);
  if (!complete) return {entry};
  const answer = q.gitJob ? changes[0].action : q.parts.length === 1 ? q.parts[0].decision :
    q.parts.map((r,i) => (i+1) + '. ' + r.title + '：' + r.decision).join('\n');
  return { entry, answer };
}
export function replyReview(q, body, spec = {}) {
  q.parts ??= parts(q);
  const item = spec.item ?? (q.parts.length === 1 ? 1 : null);
  const row = q.parts[item-1];
  required(Number.isInteger(item) && row && nonempty(body), '請指定項次 item（從 1 開始）及回覆');
  required(!q.gitJob || spec.content === undefined && spec.files === undefined, 'Git 清單不可由回覆改寫');
  if (!q.brief && !q.gitJob && spec.content !== undefined) required(spec.brief && spec.title, '改寫舊題請提供 title 和 brief');
  const nextKind = spec.kind ?? q.kind;
  if (nextKind !== q.kind) required(['discussion','clarification','proposal','report','question'].includes(q.kind) &&
    ['discussion','clarification','proposal','report','question'].includes(nextKind) && spec.brief, '轉換審奏類型需完整 brief，不能轉為授權');
  const submitted = spec.brief !== undefined || spec.title !== undefined;
  required(!q.execution || !(submitted || spec.files !== undefined || spec.content !== undefined), '授權範圍不可改寫，請撤題後重新提出');
  required(!submitted || !q.gitJob, 'Git 題目不可改寫');
  const title = spec.title ?? q.question;
  const next = submitted ? briefFor(title, nextKind || 'question', spec.brief) : q.brief;
  const changing = nextKind !== q.kind || title !== q.question || JSON.stringify(next) !== JSON.stringify(q.brief);
  if (changing) {
    required(!q.parts.some(part => part.decision), '已有部分決定，不可更換整題方案');
    const previous = displayBrief(q, q.kind);
    const snapshot = previous ? [q.question, previous.background, previous.proposal, ...previous.choices].join('\n') : q.question;
    for (const part of q.parts) {
      part.log.push({ action:'舊版題目', text:snapshot, version:part.version, at:new Date().toISOString() });
      if (part.title === q.question) part.title = title;
      if (part !== row) part.version++;
    }
    q.kind = nextKind;
    q.question = title;
    q.brief = next;
  }
  const nextFiles = spec.files === undefined ? row.files : files(spec.files);
  const refreshed = (submitted || spec.files !== undefined || spec.content !== undefined) && q.attachment && !currentFile(q.attachment);
  if (changing || refreshed || (spec.content !== undefined && spec.content !== row.content) || JSON.stringify(nextFiles) !== JSON.stringify(row.files)) {
    required(spec.content === undefined || typeof spec.content === 'string', '內容需為文字');
    if (row.content) row.log.push({ action:'舊版', text:row.content, version:row.version, at:new Date().toISOString() });
    if (spec.content !== undefined) row.content = spec.content;
    row.files = nextFiles;
    if (q.attachment && !currentFile(q.attachment)) {
      required(q.parts.length === 1, '共用附件變更請另開新版審查');
      q.attachment = files([q.file])[0];
    }
    row.version++;
    delete row.decision;
    delete row.waiting;
  } else if (row.waiting === '回覆') delete row.waiting;
  row.log.push({ action:'代理回覆', text:body, version:row.version, at:new Date().toISOString() });
  q.revision = randomUUID();
}

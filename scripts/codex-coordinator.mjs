import { toolResult, withoutWake, wakeContext } from '../skills/edict/hooks/output.js';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { access, coordinateResponse } from '../src/coordinator.mjs';
import { codexSession } from '../src/session.mjs';
import { Workflow } from '../src/workflow.mjs';

const tool = {
  name: 'coordinate',
  description: 'Edict 太子協調工具。session 填 init/交棒的 Edict ID。action 填 Edict 子命令，例如 team send、team ensure、work add、work show、board、sync、control pause、off。target 填成員或角色，options 放不含 -- 的參數，spec 放 JSON 物件。inbox 收信，reply 回覆，長結果用 action=result、target=結果編號，options.field 指定欄位、page 指定頁碼。guide 讀指引。',
  inputSchema: { type: 'object', required: ['session', 'action'], additionalProperties: false, properties: {
    session: { type: 'string' }, action: { type: 'string' }, target: { type: 'string' },
    options: { type: 'object' }, spec: { type: 'object' },
  } },
};

function denial(event) {
  const session = codexSession(event.session_id);
  const { role } = access(session);
  if (event.tool_name === 'mcp__edict__coordinate') {
    if (role === 'owner' && event.tool_input?.session === session) return;
    return '不允許代替其他對話協調，請確認太子身分。';
  }
  if (role === 'inactive' || role === 'worker') return;
  if (role === 'unknown') return 'Edict 未確認身分，請核對 Orca 連線。';
  if (['request_user_input', 'update_plan', 'tool_search'].includes(event.tool_name)) return;
  return '太子請用 mcp__edict__coordinate。調查交翰林，規劃交中書，收信使用 inbox。';
}

function rpc({ id, method, params }) {
  if (id === undefined) return;
  const response = { jsonrpc: '2.0', id };
  if (method === 'initialize') response.result = {
    protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'edict', version: '1.0.0' },
  };
  else if (method === 'ping') response.result = {};
  else if (method === 'tools/list') response.result = { tools: [tool] };
  else if (method === 'tools/call' && params?.name === tool.name) {
    try {
      const request = params.arguments;
      const text = toolResult(coordinateResponse(request.session, request), request);
      if (request.action === 'inspect') {
        const {preview,notice}=JSON.parse(text);
        const data=new Workflow(request.session).mediaPreview(access(request.session).run,preview,true,true);
        const mimeType=/png$/i.test(preview)?'image/png':/webp$/i.test(preview)?'image/webp':'image/jpeg';
        response.result={content:[{type:'text',text:notice.replace('請用 Read 查看此預覽。','')},{type:'image',mimeType,data}]};
      } else response.result = { content: [{ type: 'text', text }] };
    } catch (error) {
      response.result = { isError: true, content: [{ type: 'text', text: error.message.slice(0,4096) }] };
    }
  } else response.error = { code: -32601, message: 'Method not found' };
  return response;
}

if (process.argv[2] === 'receive') {
  try {
    const event = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (event.hook_event_name === 'UserPromptSubmit' && event.session_id && event.prompt?.trim()
      && !/^\s*(?:<hook_prompt\b|\/\w)/.test(event.prompt)) {
      const prompt=withoutWake(event.prompt);
      const session = codexSession(event.session_id);
      const { role, run } = access(session);
      if (role === 'unknown' && prompt.trim()) throw new Error('無法確認太子身分');
      if (role === 'owner' && run) {
        const receipt = prompt.trim() && new Workflow(session).receive(run, prompt);
        console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit',
          additionalContext: !receipt ? wakeContext : `[edict] 已收件 ${receipt.id}，共 ${receipt.pending} 則待核對。部分處理用 remind link，整則都有去向才用 remind resolve。以 remind requests 查漏。` } }));
      }
    }
  } catch (error) {
    console.log(JSON.stringify({ systemMessage: 'Edict 未確認收件：' + error.message }));
  }
} else if (process.argv[2] === 'hook') {
  let reason;
  try { reason = denial(JSON.parse(fs.readFileSync(0, 'utf8'))); }
  catch (error) { reason = 'Edict 無法確認身分：' + error.message; }
  if (reason) console.log(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
  } }));
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    try {
      const response = rpc(JSON.parse(line));
      if (response) console.log(JSON.stringify(response));
    } catch {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
    }
  }
}

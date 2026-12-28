import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaults } from '../src/config.mjs';
import { activate, bindCodexThread, codexSession, writeSession } from '../src/session.mjs';
import { access, coordinate } from '../src/coordinator.mjs';

const session = 'codex:example';
function isolate(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-tool-'));
  const previous = process.env.EDICT_HOME;
  process.env.EDICT_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.EDICT_HOME;
    else process.env.EDICT_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

function codex(events, ...args) {
  const child = spawnSync(process.execPath, ['scripts/codex-coordinator.mjs', ...args], {
    encoding: 'utf8', input: events.map(value => JSON.stringify(value)).join('\n'),
    env: { ...process.env, EDICT_AUTO_RELAY: '0', ORCA_CLI_COMMAND: 'missing-orca-test' },
  });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('Codex restricts active threads and follows the actual handoff session', t => {
  isolate(t);
  const hook = (tool_name, id) => codex([{ session_id: 'example', tool_name, tool_input: { session: id } }], 'hook')[0]?.hookSpecificOutput.permissionDecision;
  assert.equal(hook('Bash'), undefined);
  activate(session, defaults(), process.cwd());
  for (const tool of ['Bash', 'apply_patch', 'mcp__other__read']) assert.equal(hook(tool), 'deny');
  assert.equal(hook('mcp__edict__coordinate', session), undefined);
  assert.equal(hook('mcp__edict__coordinate', 'claude:old'), 'deny');
  activate('claude:old', defaults(), process.cwd());
  bindCodexThread('claude:old', 'example');
  assert.equal(hook('mcp__edict__coordinate', 'claude:old'), undefined);
  assert.equal(hook('mcp__edict__coordinate', session), 'deny');
  bindCodexThread(session, 'example');
  assert.equal(codexSession('example'), session);
});

test('Codex MCP exposes only coordinate, runs the CLI and releases tools after off', t => {
  isolate(t);
  activate(session, defaults(), process.cwd());
  const call = action => ({ method: 'tools/call', params: { name: 'coordinate', arguments: { session, action } } });
  const replies = codex([{ method: 'initialize' }, { method: 'tools/list' }, call('context'), call('work result'), call('off')]
    .map((request, id) => ({ jsonrpc: '2.0', id, ...request }))).map(response => response.result);
  assert.equal(replies[0].serverInfo.name, 'edict');
  assert.deepEqual(replies[1].tools.map(tool => tool.name), ['coordinate']);
  assert.match(replies[2].content[0].text, /codex:example/);
  assert.equal(replies[3].isError, true);
  assert.equal(replies[4].isError, undefined);
  assert.equal(access(session).role, 'inactive');
});

test('only a verified owner may coordinate, without changing session, run or spec transport', t => {
  isolate(t);
  const state = activate(session, defaults(), process.cwd());
  state.runId = 'run_test';
  writeSession(state);
  const worker = { identity: () => ({ dispatchId: 'd' }) };
  assert.equal(access(session, worker).role, 'worker');
  assert.equal(access(session, { identity() { throw Error(); } }).role, 'unknown');
  assert.throws(() => coordinate(session, { action: 'inbox' }, worker), /身分/);
  const owner = { identity: () => ({ owner: true }), call: args => args };
  const send = request => coordinate(session, request, owner);
  assert.deepEqual(JSON.parse(send({ action: 'inbox' })), ['orchestration', 'check', '--run', 'run_test']);
  const inbox=messages=>JSON.parse(coordinate(session,{action:'inbox'},{...owner,call:()=>({messages})}));
  assert.equal(inbox([]).quiet,true);
  const pending=[{body:'已接手'},{body:'先停止'}];
  assert.deepEqual(inbox(pending),{messages:pending});
  assert.match(send({ action: 'guide', target: 'active' }), /協調流程/);
  assert.throws(() => send({action:'remind web'}), /非太子/);
  assert.throws(() => send({action:'board',options:{brief:true}}), /僅供使用者/);
  for (const action of ['remind ask','remind reply']) {
    const spec = action === 'remind ask' ? {kind:'report'} : {item:1,content:'新版'};
    coordinate(session,{action,spec,options:{text:'全文'}},owner,(_,args,init)=>{
      assert.deepEqual(args.slice(-2),['--spec-file','-']);
      assert.deepEqual(JSON.parse(init.input),spec);
      return {status:0,stdout:'ok'};
    });
  }
  assert.throws(() => send({ action: 'guide', target: '../config' }), /指引/);
  for (const key of ['session', 'run', 'spec-file', 'import-config', 'project']) {
    assert.throws(() => send({ action: 'team ensure', target: 'hanlin', options: { [key]: 'other' } }), /覆寫/);
  }
  assert.throws(() => send({ action: 'team ensure', target: '--run' }), /格式/);
  assert.throws(() => send({ action: 'team ensure', target: 'hanlin' }), /spec/);
  const spec = { spec: '查證 "引號"\n$(echo test)' };
  const result = coordinate(session, { action: 'team ensure', target: 'hanlin', options: { new: true }, spec }, owner,
    (program, args, init) => {
      assert.equal(program, process.execPath);
      assert.deepEqual(args.slice(1), ['team', 'ensure', 'hanlin', '--session', session, '--run', 'run_test', '--new', '--spec-file', '-']);
      assert.deepEqual(JSON.parse(init.input), spec);
      return { status: 0, stdout: 'queued' };
    });
  assert.equal(result, 'queued');
});

import {toolResult} from '../skills/edict/hooks/output.js';
test('snapshot pages bound output and read the same result only in the same scope',()=>{
  const scope='one', value='字'.repeat(2999)+'😀'+'x'.repeat(5000);
  const text=JSON.stringify({items:[{id:'W-053',value}],history:['A'.repeat(100000)]});
  const first=toolResult({scope,text},{action:'work show'});
  assert.ok(first.length<=4096 && first.includes('W-053'));
  const target=first.match(/target=(\S+)/)[1];
  const request={action:'result',target,options:{field:'items.0.value'}};
  assert.throws(()=>toolResult({scope:'other'},request),/找不到/);
  let result='';
  for(let page=1;page<=3;page++){
    request.options.page=page;
    result+=toolResult({scope},request).split('\n')[1];
  }
  assert.equal(result,value);
  assert.throws(()=>toolResult({scope},{...request,options:{field:'constructor'}}),/欄位/);
});

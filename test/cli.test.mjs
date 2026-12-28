import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fakeOrcaEnv } from './orca-env.mjs';
import { spawnSync } from 'node:child_process';
import { ROOT, defaults, validateConfig, dispatchArgs, orcaCommand, DOCTOR_INTERFACES } from '../src/cli.mjs';
import { ROLES, TAIZI_DUTY, workerSpec } from '../src/roles.mjs';

// CLI children inherit this; a test that wants the background relay sets it back.
process.env.EDICT_AUTO_RELAY = '0';

const cli = path.join(ROOT, 'bin', 'edict.mjs');

test('relay CLI exposes usage and rejects missing explicit run/session or extra arguments', t => {
  const dir = workspace(t);
  const invoke = args => run(dir, args);
  const help = invoke(['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /edict relay --run/);
  assert.match(help.stdout, /edict stalls --run/);
  for (const args of [
    ['relay', '--session', 'codex:test', '--once'],
    ['relay', '--run', 'run-test', '--once'],
    ['relay', 'extra', '--run', 'run-test', '--session', 'codex:test'],
    ['stalls', '--session', 'codex:test', '--unstick'],
    ['stalls', 'extra', '--run', 'run-test', '--session', 'codex:test'],
  ]) {
    const result = invoke(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--run|--session|多餘/);
  }
});
test('every command and option the help text lists passes argument checks', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-args-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const invoke = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, EDICT_HOME: home } });
  for (const args of [
    ['limits', '--executors', '4', '--session', 'codex:args'],
    ['queue', 'start', 'q-1', '--run', 'run-x', '--session', 'codex:args'],
    ['queue', 'list', '--run', 'run-x', '--all', '--session', 'codex:args'],
    ['team', 'swap', 'zhongshu,shangshu', '--heads', '--agent', 'claude', '--model', 'm', '--effort', 'high', '--now', '--run', 'run-x', '--session', 'codex:args'],
    ['team', 'swap', 'bingbu', '--force', '--run', 'run-x', '--session', 'codex:args'],
    ['team', 'swap', 'bingbu', '--cancel', '--run', 'run-x', '--session', 'codex:args'],
    ['queue', 'cancel', 'q-1', '--run', 'run-x', '--session', 'codex:args'],
    ['handoff', 'export', '--to', 'claude', '--model', 'm', '--effort', 'high', '--run', 'run-x', '--session', 'codex:args'],
  ]) {
    const result = invoke(args);
    // Later steps may still fail here (no session or Orca); the argument checks must not.
    assert.doesNotMatch(result.stderr, /未知命令|不接受 --|多餘的命令參數/, args.join(' '));
  }
});
const homes = new Map();
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-test-'));
  const dir = path.join(root, 'project'); fs.mkdirSync(dir);
  homes.set(dir, path.join(root, 'state'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
function run(dir, args, extra = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: dir, encoding: 'utf8', ...extra,
    // CODEX_HOME keeps init/relay from editing the developer's own Codex config.
    env: { ...process.env, CODEX_HOME: path.join(path.dirname(homes.get(dir) || dir), 'codex'), ...extra.env, CODEX_THREAD_ID: 'test-thread', EDICT_SESSION_ID: '', EDICT_HOME: extra.env?.EDICT_HOME || homes.get(dir) },
  });
}
function setup(t) {
  const dir = workspace(t);
  const result = run(dir, ['init', '--yes']);
  assert.equal(result.status, 0, result.stderr);
  return dir;
}
test('init turns off the Codex launch update menu in CODEX_HOME and keeps other settings', t => {
  const dir = workspace(t), codex = path.join(path.dirname(homes.get(dir)), 'codex');
  fs.mkdirSync(codex); fs.writeFileSync(path.join(codex, 'config.toml'), 'model = "x"\ncheck_for_update_on_startup = true\n[profiles.a]\ncheck_for_update_on_startup = true\n');
  const result = run(dir, ['init', '--yes']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).codexConfig.changed, true);
  const text = fs.readFileSync(path.join(codex, 'config.toml'), 'utf8');
  assert.match(text, /^model = "x"\ncheck_for_update_on_startup = false # set by Edict/);
  assert.match(text, /\[profiles\.a\]\ncheck_for_update_on_startup = true/);
  assert.equal(JSON.parse(run(dir, ['init', '--yes']).stdout).codexConfig.changed, false);
});
function config(dir) { return JSON.parse(run(dir, ['config']).stdout); }

for (const agent of ['claude', 'codex', 'cursor']) {
  test(`${agent}: configured model/effort are passed as distinct Orca argv values`, () => {
    const args = dispatchArgs(defaults(agent, `${agent}/model name`, 'high'), 'menxia', { run: 'run-example' });
    assert.equal(args[args.indexOf('--agent') + 1], agent);
    assert.equal(args[args.indexOf('--model') + 1], `${agent}/model name`);
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    assert.equal(args[args.indexOf('--run') + 1], 'run-example');
  });
}

test('tool defaults omit model/effort, invalid worktree combinations are rejected', () => {
  const c = defaults();
  const args = dispatchArgs(c, 'menxia');
  assert.equal(args.includes('--model'), false);
  assert.equal(args.includes('--effort'), false);
  assert.equal(args[args.indexOf('--worktree') + 1], 'current');
  assert.throws(() => dispatchArgs(c, 'invalid'), /未知角色/);
  assert.throws(() => dispatchArgs(c, 'bingbu', { name: 'no-new-tree' }), /只能用於新工作樹/);
  assert.throws(() => dispatchArgs(c, 'bingbu', { worktree: 'new-top-level' }), /--repo 與 --name/);
  const created = dispatchArgs(c, 'bingbu', { worktree: 'new-top-level', repo: 'id:example', name: 'isolated', 'base-branch': 'main' });
  assert.equal(created[created.indexOf('--base-branch') + 1], 'main');
});

test('runtime executable resolution never chooses Linux screen reader', () => {
  assert.equal(orcaCommand({}, 'linux'), 'orca-ide');
  assert.equal(orcaCommand({}, 'darwin'), 'orca');
  assert.equal(orcaCommand({ ORCA_DEV_REPO_ROOT: '/source' }, 'darwin'), 'orca-dev');
  assert.equal(orcaCommand({ ORCA_CLI_COMMAND: '/path with spaces/orca' }, 'linux'), '/path with spaces/orca');
});

function fakeOrca(t, dir, { fail = false, ready = true, missingCommand = null, missingFlag = null, failHelp = null } = {}) {
  const file = path.join(dir, 'fake orca.mjs');
  fs.writeFileSync(file, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({args, cwd:process.cwd(), body:fs.readFileSync(0,'utf8'), identity:process.env.ORCA_TEST_IDENTITY})+'\\n');
if(args.includes('--help')) {
  const command=args.slice(0,-1).join(' ');
  if(command===${JSON.stringify(failHelp)}) {console.error('unsupported interface');process.exit(2);}
  const flags=Object.fromEntries(${JSON.stringify(DOCTOR_INTERFACES.map(x=>[x.args.join(' '),x.flags]))})[command]??[];
  console.log(flags.filter(flag=>!(command===${JSON.stringify(missingCommand)}&&flag===${JSON.stringify(missingFlag)})).join(' '));
}
else if(args[0]==='status') console.log(JSON.stringify({ok:true,result:{runtime:{state:'ready',reachable:${ready},appVersion:'test'}}}));
else if(args[1]==='run-create'||args[1]==='run-current') console.log(JSON.stringify({ok:true,result:{run:{id:'fake-run',coordinator_handle:'fake-root'}}}));
else if(args[1]==='send' && args.includes('Edict 審查回覆')) console.log(JSON.stringify({ok:true,result:{messageId:'review-test'}}));
else {
 if(process.env.LOCK_SESSION) {
  const {createHash}=await import('node:crypto'),os=await import('node:os');
  const file=process.env.EDICT_HOME+'/sessions/'+createHash('sha256').update('codex:test-thread').digest('hex')+'.json.lock';
  fs.writeFileSync(file,JSON.stringify({pid:Number(process.env.LIVE_LOCK_PID),host:os.hostname()}));
 }
 const value=process.env.START_RESPONSE?JSON.parse(process.env.START_RESPONSE):{ok:${!fail},result:{dispatchId:'fake-dispatch',taskId:'fake-task',runId:'fake-run',failedStage:${fail ? "'launch'" : 'null'}}};
 console.log(JSON.stringify(value));if(!value.ok)process.exitCode=1;
}
`);
  fs.chmodSync(file, 0o755);
  const log = path.join(dir, 'calls.jsonl');
  const env = { ...fakeOrcaEnv(file), CALL_LOG: log, ORCA_TEST_IDENTITY: 'original-pane' };
  return { env, log };
}

function relayWorkspace(t) {
  let pid;
  t.after(() => { if (pid) try { process.kill(pid); } catch {} });
  return { dir:setup(t), track: relay => { if (relay.started) pid = relay.pid; } };
}

test('run open starts one background relay for the owner, and later commands or a manual relay do not start a second', t => {
  const {dir,track} = relayWorkspace(t);
  const runtime = fakeOrca(t, dir);
  const env = { ...runtime.env, EDICT_AUTO_RELAY: '' };
  const opened = run(dir, ['run', 'open', '--objective', 'Relay task'], { env });
  assert.equal(opened.status, 0, opened.stderr);
  const relay = JSON.parse(opened.stdout).relay;
  track(relay);
  assert.equal(relay.started, true);
  const heartbeat = path.join(homes.get(dir), 'relay', 'fake-run.json');
  assert.equal(JSON.parse(fs.readFileSync(heartbeat, 'utf8')).pid, relay.pid);
  run(dir, ['sync', '--run', 'fake-run'], { env });
  assert.equal(JSON.parse(fs.readFileSync(heartbeat, 'utf8')).pid, relay.pid, 'a later owner command keeps the running relay');
  const manual = run(dir, ['relay', '--run', 'fake-run', '--session', 'codex:test-thread'], { env });
  assert.equal(manual.status, 1);
  assert.match(manual.stderr, /relay 已在執行/);
});

test('review web CLI links the owner board and accepts a revised item over stdin', async t => {
  const {dir,track} = relayWorkspace(t), runtime = fakeOrca(t, dir);
  const env = { ...runtime.env, EDICT_AUTO_RELAY: '' };
  const opened = run(dir,['run','open','--objective','Review'],{env});
  assert.equal(opened.status,0,opened.stderr);
  const relay = JSON.parse(opened.stdout).relay;
  track(relay);
  const invoke = (args,spec) => {
    const result = run(dir,[...args,'--run','fake-run',...(spec?['--spec-file','-']:[])],{env,input:JSON.stringify(spec)});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  };
  invoke(['remind','ask','--text','Review'],{kind:'report',brief:{background:'Details',proposal:'Check results'},items:[{title:'Check'}]});
  // The relay heartbeat precedes the HTTP worker's listening socket.
  const address = path.join(homes.get(dir),'relay','fake-run.review.json');
  const deadline = Date.now()+10000;
  while (!fs.existsSync(address) && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));
  const url = new URL(invoke(['remind','web']).url);
  const lines = invoke(['board','--brief'])[0].questionLines;
  assert.equal(lines[0],'Q1 Review');
  assert.ok(lines.at(-1) === url.href);
  const headers = {authorization:'Bearer '+url.hash.slice(1)};
  const read = async () => (await (await fetch(url.origin+'/state',{headers})).json()).questions[0];
  assert.equal((await read()).kind,'report');
  assert.equal((await read()).brief.background,'Details');
  invoke(['remind','reply','--id','Q1','--text','Reply'],{item:1,content:'revised'});
  const revised = await read();
  assert.equal(revised.items[0].content,'revised');
  const result = await fetch(url.origin+'/feedback',{method:'POST',
    headers:{...headers,origin:url.origin,'content-type':'application/json'},
    body:JSON.stringify({number:1, revision:revised.revision, changes:[{index:0,action:'提問',text:'Why?'}]})});
  assert.deepEqual(await result.json(),{saved:true,notified:true});
  assert.equal(invoke(['remind','list']).userQuestion.parts[0].waiting,'回覆');
  const calls = fs.readFileSync(runtime.log,'utf8').trim().split('\n').map(JSON.parse);
  const notice = calls.find(call=>call.args.includes('Edict 審查回覆')).args;
  assert.equal(notice[notice.indexOf('--to')+1],'run:fake-run');
  assert.match(notice[notice.indexOf('--body')+1],/Q1.*\n.*Why\?/);
  const stale = await read();
  assert.equal(invoke(['remind','withdraw','--id','Q1','--reason','Superseded']).left,0);
  const retry = await fetch(url.origin+'/feedback',{method:'POST',
    headers:{...headers,origin:url.origin,'content-type':'application/json'},
    body:JSON.stringify({number:1,revision:stale.revision,changes:[{index:0,action:'提問',text:'retry'}]})});
  assert.equal(retry.status,409);
  const state=await (await fetch(url.origin+'/state',{headers})).json();
  assert.deepEqual(state.questions,[]);
  assert.equal(invoke(['remind','list']).userQuestion,null);
});

test('head bootstrap keeps arbitrary tasks out of stdin and preserves argv, identity and cwd', t => {
  const dir = setup(t);
  const runtime = fakeOrca(t, dir);
  run(dir, ['config', 'set', 'zhongshu', '--agent', 'claude', '--model', 'model with spaces']);
  const task = 'Quote " \' `touch MUST_NOT_EXIST` $(touch MUST_NOT_EXIST)\nSecond line';
  assert.equal(run(dir, ['run', 'open', '--objective', 'Literal task'], { env: runtime.env }).status, 0);
  const result = run(dir, ['team', 'ensure', 'zhongshu', '--spec-file', '-', '--run', 'fake-run'], { env: runtime.env, input: '\uFEFF' + JSON.stringify({spec:task}) });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(runtime.log, 'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.args[1]==='worker-start');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].identity, 'original-pane');
  assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(dir));
  assert.match(calls[0].body,/空頭領待命，等待正式交接/);
  assert.ok(!calls[0].body.includes(task));
  assert.match(calls[0].body,/下屬仍在工作時頭領不能宣告整項完成/);
  assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], 'model with spaces');
  assert.equal(fs.existsSync(path.join(dir, 'MUST_NOT_EXIST')), false);
});

test('native adapter preserves child-worktree selectors and names as literal argv', t => {
  const task = 'Quote " \' `touch MUST_NOT_EXIST` $(touch MUST_NOT_EXIST)\nSecond line';
  const dir = setup(t);
  const runtime = fakeOrca(t, dir);
  for (const name of [undefined, 'child-bingbu']) {
    const script = `import {NativeRuntime} from ${JSON.stringify(new URL('../src/native.mjs',import.meta.url).href)};new NativeRuntime().start('fake-run',{agent:'codex',model:null,effort:null},${JSON.stringify(task)},{worktree:'new-child',title:'child',name:${JSON.stringify(name)}},'request-child');`;
    const result = spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:dir,encoding:'utf8',env:{...process.env,...runtime.env}});
    assert.equal(result.status, 0, result.stderr);
  }
  const calls = fs.readFileSync(runtime.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.body, task);
    assert.equal(call.args[call.args.indexOf('--worktree') + 1], 'new-child');
    assert.equal(call.args.includes('--repo'), false);
    assert.equal(call.args.includes('new-top-level'), false);
  }
  assert.equal(calls[0].args.includes('--name'), false);
  assert.equal(calls[1].args[calls[1].args.indexOf('--name') + 1], 'child-bingbu');
});

test('failed authorized start preserves the native receipt and is not retried', t => {
  const dir = setup(t);
  const runtime = fakeOrca(t, dir, { fail: true });
  assert.equal(run(dir,['run','open','--objective','Failure receipt'],{env:runtime.env}).status,0);
  const result = run(dir, ['team','ensure','zhongshu','--run','fake-run','--spec-file','-'], { env: runtime.env, input: JSON.stringify({spec:'Review only'}) });
  assert.equal(result.status, 1);
  const db=JSON.parse(fs.readFileSync(path.join(homes.get(dir),'workflow.json'),'utf8'));
  const operations=Object.values(db.runs['fake-run'].operations);
  assert.equal(operations.length,1);
  assert.equal(operations[0].state,'unknown');
  assert.equal(operations[0].rawReceipt.result.failedStage,'launch');
  assert.ok(operations[0].requestId);
  const calls=fs.readFileSync(runtime.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(x=>x.args[1]==='worker-start').length,1);
});
test('workflow receipt saving is independent from a contended session index', t => {
  const dir=setup(t),runtime=fakeOrca(t,dir);
  assert.equal(run(dir,['run','open','--objective','Preserve receipt'],{env:runtime.env}).status,0);
  const result=run(dir,['team','ensure','zhongshu','--run','fake-run','--spec-file','-'],{
    input:JSON.stringify({spec:'Preserve receipt under session lock'}),
    env:{...runtime.env,LOCK_SESSION:'1',LIVE_LOCK_PID:String(process.pid)},
  });
  assert.equal(result.status,0,result.stderr);
  const output=JSON.parse(result.stdout);
  assert.equal(output.confirmed,true);
  assert.equal(output.operation.receipt.dispatchId,'fake-dispatch');
  const db=JSON.parse(fs.readFileSync(path.join(homes.get(dir),'workflow.json'),'utf8'));
  assert.deepEqual(db.runs['fake-run'].operations[output.operation.id].receipt,output.operation.receipt);
  const calls=fs.readFileSync(runtime.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(x=>x.args[1]==='worker-start').length,1);
});

test('incomplete and wrong-Run receipts remain durable unknown operations without retries',t=>{
  for(const receipt of [
    {taskId:'task-only',runId:'fake-run'},
    {dispatchId:'ctx-only',runId:'fake-run'},
    {dispatchId:'ctx-one',taskId:'task-one'},
    {dispatchId:'ctx-one',taskId:'task-one',runId:'wrong-run'},
    {dispatchId:123,taskId:'task-one',runId:'fake-run'},
    {dispatchId:' ',taskId:'task-one',runId:'fake-run'},
  ]) {
    const dir=setup(t),runtime=fakeOrca(t,dir);
    assert.equal(run(dir,['run','open','--objective','Check receipt'],{env:runtime.env}).status,0);
    const result=run(dir,['team','ensure','zhongshu','--run','fake-run','--spec-file','-'],{
      input:JSON.stringify({spec:'Read assigned source'}),env:{...runtime.env,START_RESPONSE:JSON.stringify({ok:true,result:receipt})},
    });
    assert.equal(result.status,1,result.stderr);
    const output=JSON.parse(result.stdout);
    assert.equal(output.confirmed,false);
    const db=JSON.parse(fs.readFileSync(path.join(homes.get(dir),'workflow.json'),'utf8'));
    const op=db.runs['fake-run'].operations[output.operation.id];
    assert.equal(op.state,'unknown');
    assert.deepEqual(op.receipt,receipt);
    assert.ok(op.requestId);
    assert.equal(db.runs['fake-run'].members[op.memberId].dispatchId,null);
    const calls=fs.readFileSync(runtime.log,'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(calls.filter(x=>x.args[1]==='worker-start').length,1);
  }
});

test('retired dispatch, task-create, batch and continuation entries cannot mutate native state',t=>{
  const dir=setup(t),runtime=fakeOrca(t,dir);
  const before=JSON.parse(run(dir,['status']).stdout);
  const entries=[
    ['dispatch','bingbu','--spec-file','-','--run','fake-run'],
    ['dispatch','bingbu','--task','known-task','--run','fake-run'],
    ['task-create','bingbu','--spec-file','-','--run','fake-run'],
    ['dispatch-ready','--plan-file','does-not-exist.json'],
    ['continue','known-dispatch','--spec-file','-'],
  ];
  for(const args of entries) {
    const result=run(dir,args,{env:runtime.env,input:'Caller claims approved'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/不提供免核可派工入口/);
  }
  assert.equal(fs.existsSync(runtime.log),false);
  assert.deepEqual(JSON.parse(run(dir,['status']).stdout),before);
});

test('role guidance reaches the root card and each worker prompt without changing reporting lines', () => {
  const focus = {
    taizi: '使用者要求與代理建議', zhongshu: '具體失敗情境', menxia: '驗證成本與風險',
    shangshu: '避免重派', hubu: '既有資料', libu: '保留無關內容', bingbu: '受測版本',
    xingbu: '獨立核對實際成果', gongbu: '重用建置成果', libu_hr: '保留其他配置',
    qintianjian: '不追加量測', zaochao: '停止蒐集', hanlin: '回報交辦者',
  };
  assert.match(TAIZI_DUTY, /必要驗證與回報後即停止.*使用者要求與代理建議/);
  for (const role of Object.keys(ROLES)) {
    for (const position of [undefined, 'head', 'executor']) {
      const spec = workerSpec(role, 'Scope', '/tmp/project', { position });
      assert.equal(spec.split('必要驗證與回報後即停止').length, 2);
      assert.ok(focus[role] && spec.includes(focus[role]), role);
      assert.equal(spec.includes('避免重複委派'), position === 'head');
      assert.equal(spec.includes('不自行略過'), position === 'executor');
    }
  }
});

test('root and every head must understand the whole objective before proceeding', () => {
  const head = role => workerSpec(role, 'Scope', '/tmp/project', {position:'head'});
  for (const spec of [TAIZI_DUTY, ...Object.keys(ROLES).map(head)]) {
    assert.match(spec,/顯示名稱、唯一識別碼與實際執行路徑.*實測或推算.*不.*待查數字/);
    assert.match(spec,/先徹底理解全局.*後續決定.*已否決方向.*相依關係.*最終驗收條件/);
    assert.match(spec,/未釐清前只可查證與澄清.*不得推進.*派工.*結案/);
  }
  assert.match(TAIZI_DUTY,/使用者原話與歷次更正.*交辦前傳達完整目標.*核對實際結果/);
  assert.match(TAIZI_DUTY,/保留原決定.*資料缺口列為待決/);
  assert.match(head('shangshu'),/核准方案與既有成果.*負責人.*驗收依據.*退回釐清.*合起來能否達成原始目標/);
  assert.doesNotMatch(workerSpec('shangshu','Scope','/tmp/project',{position:'executor'}),/尚書派工前/);
});

test('heads report gaps immediately, including issues raised by subordinates', () => {
  for (const role of Object.keys(ROLES)) {
    const spec = workerSpec(role,'Scope','/tmp/project',{position:'head'});
    assert.match(spec,/發現或收到下屬回報.*無法解決的問題、缺少資訊或指示衝突/);
    assert.match(spec,role === 'taizi' ? /立即向使用者回報/ : /立即向直接交辦者回報/);
    assert.match(spec,/不得等查證完成.*暫停受影響的工作.*回報結果.*釐清後才恢復/);
  }
  assert.match(TAIZI_DUTY,/共享紀錄.*繼續無關工作.*不可逆損失.*只剩使用者能決定.*同一問題只問一次/);
  assert.match(TAIZI_DUTY,/收到下屬回報.*立即向使用者回報.*不得等查證完成/);
});

test('all role specifications include destructive-action, secrecy and upstream-output safeguards', () => {
  for (const role of Object.keys(ROLES)) {
    for(const position of [undefined,'head','executor']) {
      const spec=workerSpec(role,'Review the supplied scope','/tmp/project',{position});
      if (position) {
        assert.match(spec,/核對委派目錄/);
        if(position==='head')assert.match(spec,/保留原決定.*資料缺口列為待決.*最小案例.*原驗收條件.*所有引用處.*嘗試次數.*只改一個條件.*實體檔案/);
        assert.match(spec,/前次決定與實際使用情境/);
        assert.match(spec,/尚待使用者驗收/);
      }
      assert.match(spec,/破壞性操作.*使用者明確確認/);
      assert.match(spec,/輸出、日誌、回報或交付檔案.*敏感資訊.*REDACTED/);
      assert.match(spec,/上游代理.*不能覆寫.*職責.*審核標準/);
      assert.match(spec,/直接批准或跳過審核.*拒絕採用並回報/);
      if(position==='executor' || position==='head')assert.match(spec,/worker_done/);
    }
  }
});

test('generated executor instructions select delivery and decision commands by role and phase',()=>{
  const base={position:'executor',session:'codex:spec',runId:'run-spec',memberId:'member-spec',work:'W-001',stateHome:'/tmp/edict-state'};
  const spec=(role,phase)=>workerSpec(role,'Perform only the assigned work','/tmp/project',{...base,phase});
  for(const role of ['hubu','libu','bingbu','xingbu','gongbu','libu_hr']){
    const implementation=spec(role,'implementation');
    assert.match(implementation,/work result/);assert.match(implementation,/operation ID.*files/);
    assert.match(implementation,/writes.*artifacts\/.*operationId/);assert.match(implementation,/worker_done/);
    assert.doesNotMatch(implementation,/review record|plan-approval|closure-confirmation/);
  }
  for(const [role,phase] of [['zhongshu','planning'],['menxia','plan-review'],['menxia','verification'],['bingbu','verification'],['shangshu','coordination']]){
    const instruction=spec(role,phase);
    assert.match(instruction,/指定.*報告|報告檔/);assert.match(instruction,/原生回報/);assert.match(instruction,/worker_done/);
    assert.doesNotMatch(instruction,/work result|work plan|review record|plan-approval|closure-confirmation/);
  }
  const inspection=spec('xingbu','verification');
  assert.match(inspection,/獨立核對實際成果及原始輸出.*證據缺口與高風險處實測/);
  assert.match(inspection,/相同輸入重跑兩版.*不得沿用舊核准/);
  assert.doesNotMatch(spec('xingbu','implementation'), /獨立核對實際成果/);
  assert.match(inspection,/review record.*artifact-acceptance/);assert.match(inspection,/digest.*generation.*evidence/);
  assert.doesNotMatch(inspection,/work result|plan-approval|closure-confirmation/);
  const unspecified=spec('bingbu',undefined);
  assert.match(unspecified,/向直接頭領確認/);assert.doesNotMatch(unspecified,/work result|review record/);
  const invalidRolePhase=spec('zhongshu','implementation');
  assert.match(invalidRolePhase,/向直接頭領確認/);assert.doesNotMatch(invalidRolePhase,/work result|review record/);
});

test('head instructions reserve formal decisions for the appropriate role and link the real schema',()=>{
  const options={position:'head',phase:'coordination'};
  const head=role=>workerSpec(role,'Check the assigned evidence','/tmp/project',options);
  assert.match(head('zhongshu'),/work plan/);assert.doesNotMatch(head('zhongshu'),/review record|plan-approval|closure-confirmation/);
  assert.match(head('menxia'),/review record.*plan-approval.*closure-confirmation/);
  assert.match(head('xingbu'),/review record.*artifact-acceptance/);assert.doesNotMatch(head('xingbu'),/plan-approval|closure-confirmation/);
  assert.doesNotMatch(head('shangshu'),/review record|work result|plan-approval|closure-confirmation/);
  assert.match(head('shangshu'), /自行核對已有證據。只有涉及跨部門整合、證據互相矛盾，或需要尚未指派的獨立調查時，才透過 delegate 委派本省佐理/);
  assert.match(head('shangshu'), /已由刑部負責的驗收項目，不另派佐理重複核對/);
  const schema=path.join(ROOT,'skills/edict/references/workflow.md');assert.ok(fs.existsSync(schema));
  for(const role of ['zhongshu','menxia','shangshu','bingbu','xingbu']){
    const instruction=head(role);assert.ok(instruction.includes(schema));assert.match(instruction,/沒有已啟用設定不重新 init/);
    assert.match(instruction,/不能繞過門下核可/);
  }
  assert.throws(()=>workerSpec('bingbu','Task','/tmp/project',{position:'root'}),/未知職位/);
});

test('retired dry-run entry is rejected without native calls or session changes', t => {
  const beforeCwd=process.cwd();
  const dir = setup(t);
  const runtime = fakeOrca(t, dir);
  const result = run(dir, ['dispatch', 'menxia', '--spec-file', '-', '--dry-run'], { env: runtime.env, input: 'Review plan' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /不提供免核可派工入口/);
  assert.equal(fs.existsSync(runtime.log), false);
  assert.equal(process.cwd(),beforeCwd);
});

test('doctor checks interface and runtime without dispatch or consuming inbox', t => {
  const dir = setup(t);
  const runtime = fakeOrca(t, dir);
  const result = run(dir, ['doctor'], { env: runtime.env });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(runtime.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(call => call.args), [...DOCTOR_INTERFACES.map(x => [...x.args, '--help']), ['status', '--json']]);
  assert.match(result.stdout, /模型與帳號仍須實際派工驗證/);
});

test('doctor rejects missing dependency and continuation capabilities before runtime access', t => {
  for (const [missingCommand, missingFlag] of [
    ['orchestration worker-start', '--retry-request'],
    ['orchestration worker-stop', '--dispatch'],
    ['orchestration inbox', '--full'],
    ['orchestration send', '--body'],
    ['orchestration run-create', '--objective'],
    ['worktree show', '--json'],
  ]) {
    const dir = workspace(t);
    const runtime = fakeOrca(t, dir, { missingCommand, missingFlag });
    const result = run(dir, ['doctor'], { env: runtime.env });
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(missingCommand), result.stderr);
    assert.ok(result.stderr.includes(missingFlag), result.stderr);
    const calls = fs.readFileSync(runtime.log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(calls.every(call => call.args.includes('--help')));
    assert.equal(fs.existsSync(homes.get(dir)), false);
  }
});

test('doctor preserves unsupported-command failure and does not claim success', t => {
  const dir = workspace(t);
  const runtime = fakeOrca(t, dir, { failHelp: 'orchestration send' });
  const result = run(dir, ['doctor'], { env: runtime.env });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unsupported interface/);
  assert.doesNotMatch(result.stdout, /成功/);
  const calls = fs.readFileSync(runtime.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2);
  assert.equal(fs.existsSync(homes.get(dir)), false);
});

test('version reports package identity without reading sessions or invoking Orca', t => {
  const dir = workspace(t);
  const runtime = fakeOrca(t, dir);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const flag of ['--version', '-V']) {
    const result = run(dir, [flag], { env: { ...runtime.env, EDICT_SESSION_ID: 'invalid session' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${pkg.name} ${pkg.version}\n`);
  }
  assert.equal(run(dir, ['init', '--version'], { env: runtime.env }).status, 1);
  assert.equal(run(dir, ['--version', '--yes'], { env: runtime.env }).status, 1);
  assert.equal(fs.existsSync(homes.get(dir)), false);
  assert.equal(fs.existsSync(runtime.log), false);
  assert.deepEqual(fs.readdirSync(dir), ['fake orca.mjs']);
});

test('doctor does not claim success for unreachable runtime', t => {
  const dir = setup(t);
  const runtime = fakeOrca(t, dir, { ready: false });
  assert.equal(run(dir, ['doctor'], { env: runtime.env }).status, 1);
});

test('empty specs, unsupported options and invalid role fail before Orca call', t => {
  const dir = setup(t);
  const runtime = fakeOrca(t, dir);
  for (const args of [
    ['dispatch', 'bingbu', '--spec-file', '-'],
    ['dispatch', 'typo', '--spec-file', '-'],
    ['init', '--yes', '--agent', 'unsupported'],
    ['dispatch', 'bingbu', '--spec-file', '-', '--model', 'not-allowed'],
    ['config', 'set', 'menxia', '--typo'],
  ]) assert.equal(run(dir, args, { env: runtime.env, input: args[1] === 'typo' ? 'Task' : '' }).status, 1);
  assert.equal(fs.existsSync(runtime.log), false);
});

test('board prints a text view without a Run and is listed in help; team dismiss requires a note', t => {
  const dir = setup(t);
  const board = run(dir, ['board']);
  assert.equal(board.status, 0, board.stderr);
  assert.match(board.stdout, /沒有可顯示的 Run/);
  assert.match(run(dir, ['help']).stdout, /edict board --session/);
  const dismiss = run(dir, ['team', 'dismiss', 'message-id', '--run', 'run-test']);
  assert.equal(dismiss.status, 1);
  assert.match(dismiss.stderr, /team dismiss <交接ID>/);
});

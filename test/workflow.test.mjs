import test from 'node:test';
// Fail any write that commits a contradictory Run state (src/workflow.mjs invariantViolations).
process.env.EDICT_CHECK_INVARIANTS = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { Workflow, assertWorkflowOwner, setWorkflowEnabled, workflowStatus, workflowBoard, fileDigest, setExecutorLimit } from '../src/workflow.mjs';
import { briefOf, renderBoard } from '../src/board.mjs';
import { activate, deactivate } from '../src/session.mjs';
import { defaults } from '../src/config.mjs';
import { spawnFailure } from '../src/orca.mjs';
import { runRelay } from '../src/relay.mjs';
import { measure, report } from '../src/performance.mjs';
import { saveNativeReceipt, nativeReceipts } from '../src/workflow-receipts.mjs';
import { beat, relayBlocks, relayStatus, codeStamp } from '../src/relay-heartbeat.mjs';

function fixture(t, initial = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-workflow-'));
  const previous = process.env.EDICT_HOME;
  process.env.EDICT_HOME = path.join(dir, 'state');
  t.after(() => { if (previous === undefined) delete process.env.EDICT_HOME; else process.env.EDICT_HOME = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  const project = path.join(dir, 'project'); fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  const proof = path.join(dir, 'proof.txt'); fs.writeFileSync(proof, 'reviewed evidence');
  activate('codex:workflow', defaults(), project);
  const runtime = {
    actor: { owner: true }, calls: [], rows: [], counter: 0,
    identity() { return this.actor; },
    open() { return 'run-test'; },
    start(runId, settings, spec, options, requestId) {
      this.calls.push({ settings, spec, options, requestId });
      if (this.onStart) this.onStart();
      const dispatchId = `dispatch-${++this.counter}`, taskId = `task-${this.counter}`;
      this.rows.push({ dispatchId, state: 'ready' });
      return { dispatchId, taskId, runId };
    },
    workers() { return this.rows; },
    stallEvidence() { return { handle: 'term_test', state: 'ready', stage: 'running', liveness: 'live', agentWait: null, terminalStatus: 'running', draft: null, updatePrompt: false, menu: null }; },
    submitDraft() { assert.fail('unexpected draft submission'); },
    rename(runId, dispatchId, title) { return { state: 'applied', handle: `term_${dispatchId}`, title }; },
    stop(dispatchId) { this.rows.find(x => x.dispatchId === dispatchId).state = 'stopped'; return { dispatchId, state: 'stopped' }; },
    send(runId, dispatchId, body, requestId) { this.calls.push({ dispatchId, body, requestId }); // Orca gives every delivered message its own ID.
      return { messageId: `message-${this.calls.length}` }; },
    remind(runId, body, requestId, subject) { this.calls.push({ remind: body, requestId, subject }); return { messageId: 'reminder-test' }; },
    mailbox: [], mailboxComplete: true,
    inbox(runId, handle) { return { messages: this.mailbox.filter(x => x.to_handle === handle), complete: this.mailboxComplete }; },
  };
  const w = new Workflow('codex:workflow', runtime); w.open('Test independent work');
  const root = () => { runtime.actor = { owner: true }; };
  const as = member => { runtime.actor = { owner: false, dispatchId: member.dispatchId }; };
  const add = (id = 'W-001', options = {}) => w.add('run-test', { id, title: id, requirement: 'Implement in assigned scope', reads: ['src'], writes: ['src'], resources: [], acceptance: ['Check actual output'], ...options });
  add('W-001',initial);
  const head = (role, work = 'W-001') => w.launch('run-test', role, 'head', role === 'zhongshu' ? undefined : work, { spec: 'Perform only assigned role', generation: 1 }).member;
  const zhongshu = head('zhongshu'); as(zhongshu);
  root(); w.launch('run-test', 'menxia', 'head', undefined, { spec: 'Wait for an authorized plan handoff' });
  w.launch('run-test', 'shangshu', 'head', undefined, { spec: 'Wait for an approved execution handoff' });
  as(zhongshu);
  const plan = (work = 'W-001') => w.plan('run-test', work, { generation: 1, description: 'Write src/result.txt', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'] });
  let proposal = plan();
  const menxia = head('menxia');
  const approve = (digest = proposal.digest, work = 'W-001', verdict = 'approved') => w.review('run-test', work, { generation: 1, kind: 'plan-approval', digest, verdict, evidence: [proof] });
  as(menxia); approve();
  as(zhongshu); const shangshu = head('shangshu');
  as(shangshu); const bingbu = head('bingbu'), xingbu = head('xingbu');
  const launch = (work = 'W-001', data = {}) => w.launch('run-test', 'bingbu', 'executor', work, { spec: 'Write assigned file and submit evidence', generation: 1, ...data });
  as(bingbu);
  return { w, runtime, dir, project, proof, root, as, add, head, plan, approve, launch, zhongshu, menxia, shangshu, bingbu, xingbu, proposal };
}

import { startReviewServer, reviewUrl } from '../src/review-server.mjs';
import { coordinatorEpoch } from '../src/workflow.mjs';

const brief = {background:'需要選擇',proposal:'更新商店',options:[{label:'改',effect:'顯示全文'},{label:'保留',effect:'維持原樣'}]};
function askReview(w, id, title, file, blocks, spec={}) {
  return w.remindAsk(id,title,file,blocks,{brief:{background:'研究結束',proposal:'檢查結論'},...spec});
}

test('carry preserves run controls and cannot overwrite a newer item', t => {
  const f=fixture(t), id='run-test';
  f.root();
  f.runtime.open=()=> 'run-next';
  f.w.control(id,'pause');
  const next=f.w.open('Next',id);
  assert.equal(next.paused,true);
  assert.throws(()=>f.w.add('run-next',{title:'x',requirement:'x',acceptance:['x']}),/暫停/);
  f.w.control('run-next','resume');
  f.w.control('run-next','cancel');
  assert.throws(()=>f.w.open('Again','run-next'),/取消/);
});

test('pending work has an exclusive id across carry', t=>{
  const f=fixture(t), id='run-test', next='run-next';
  const running=f.launch();
  f.root();
  f.runtime.open=()=>next;
  f.w.open('Next',id);
  const data={title:'Second',requirement:'new',acceptance:['new test']};
  assert.throws(()=>f.w.add(next,{...data,id:'W-001'}),/等待搬入/);
  const added=f.w.add(next,data);
  assert.equal(added.id,'W-002');
  f.runtime.rows.find(x=>x.dispatchId===running.member.dispatchId).state='succeeded';
  f.w.sync(id);f.w.carry(id);
  assert.deepEqual(f.w.run(next).items[added.id].acceptance,['new test']);
  assert.equal(f.w.run(next).items['W-001'].title,'W-001');
});

test('unknown executor left in source Run receives one reminder on destination',t=>{
  const f=fixture(t);
  f.runtime.start=()=>{throw Error('response lost')};
  assert.throws(()=>f.launch(),/response lost/);
  f.root(); f.runtime.open=()=> 'run-next';
  f.w.open('Next','run-test');
  const check=()=>!!f.w.remind('run-next',{interval:0});
  assert.deepEqual([check(),check(),check()],[false,true,false]);
  assert.match(f.w.taijian('run-next').body,/舊 Run run-test W-001.*unknown/);
});

test('numbered follow-up stays in the thread without turning into a decision',t=>{
  const f=fixture(t),id='run-test'; f.root();
  askReview(f.w,id,'採用嗎？',null,[],{kind:'proposal'});
  assert.equal(f.w.remindAnswer(id,'A1: 還有哪些問題？').discussion,true);
  const part=f.w.run(id).userQuestion.parts[0];
  assert.equal(part.waiting,'回覆');
  assert.equal(part.decision,undefined);
});

test('a later instruction or existing assignment prevents duplicate direct work',t=>{
  const f=fixture(t),id='run-test'; f.root();
  const requirement='現在修正 src/c.js 的 null 輸入',userQuote=requirement+'，另研究空字串選項';
  f.w.receive(id,userQuote);
  const spec={title:'null',userQuote,requirement,acceptance:['null'],writes:['src/c.js']};
  const add=extra=>f.w.add(id,{...spec,...extra},{requireRoute:true});
  add();
  assert.throws(()=>add({directPart:1}),/交辦/);
  f.w.receive(id,userQuote);
  askReview(f.w,id,'方向？',null,[],{kind:'discussion'});
  const later=f.w.receive(id,'先不要動檔案');
  assert.throws(()=>f.w.routeRequest(id,later.id,[],'已確認',true),/先核對/);
  const refs=f.w.requests(id,later.id).rows[0].check;
  assert.ok(refs.includes('W-002'));
  f.w.routeRequest(id,later.id,[],'撤回原交辦',true,[],refs.filter(r=>r.startsWith('W')),refs.filter(r=>r.startsWith('R')));
  assert.throws(()=>add({directPart:1}),/交辦/);
});

test('partial intake stays open and unrelated review preserves a prior direct instruction',t=>{
  const f=fixture(t), id='run-test';f.root();
  const requirement='現在修正 src/c.js 的 null 輸入',userQuote=requirement+'，另研究空字串選項';
  const receipt=f.w.receive(id,userQuote);
  askReview(f.w,id,'研究？',null,[],{kind:'discussion'});
  f.w.remindWithdraw(id,'Q1','已釐清');
  const data={requirement,userQuote,title:'null',directPart:1,writes:['src/c.js'],acceptance:['null']};
  const add=extra=>f.w.add(id,{...data,...extra},{requireRoute:true});
  assert.throws(()=>add({writes:['src']}),/交辦/);
  assert.throws(()=>add({directPart:2}),/交辦/);
  add();
  assert.throws(()=>add(),/交辦/);
  assert.throws(()=>f.w.routeRequest(id,receipt.id,[],'已修正',true),/未核對/);
  assert.equal(f.w.requests(id).rows[0].parts[1].outcome,undefined);
  assert.equal(f.w.routeRequest(id,receipt.id,[],'已核對',true,[{part:2,link:'Q1'}],['W-001']).pending,0);
});

test('board and watchdog follow the owner of the next reply',t=>{
  const f=fixture(t),id='run-test'; f.root();
  const {number,revision}=askReview(f.w,id,'方向？',null,['W-001'],{kind:'discussion'}).userQuestion;
  const status=()=>briefOf(workflowBoard(f.w.session,id)[0]).line;
  assert.match(status(),/審查頁討論/);
  const epoch=coordinatorEpoch(f.w.run(id));
  const event=f.w.reviewFeedback(id,epoch,{number,revision,changes:[{index:0,action:'回覆',text:'為什麼？'}]});
  f.w.notifyFeedback(id,epoch,event);
  assert.match(status(),/待太子回覆/);
  const check=()=>!!f.w.remind(id,{interval:0});
  assert.deepEqual([check(),check(),check()],[false,true,false]);
  f.w.reviewReply(id,'Q1','已有結果');
  assert.equal(check(),false);
});

test('archived clarification supports a new grant but never authorizes writes', t => {
  const f=fixture(t), id='run-test', w=f.w;
  f.root();
  const quote='定期在腳下施放，不跟著使用者移動';
  const receipt=w.receive(id,quote);
  const row=w.requests(id,receipt.id).rows[0];
  w.routeRequest(id,receipt.id,['W-001'],'核對原話',true,row.parts.map((_,i)=>({part:i+1,link:'W-001'})),row.check);
  const work={title:'調整落點',requirement:quote,writes:['src/preview.js'],acceptance:['移動後留在原地']};
  const add=(sources,authorization)=>w.add(id,{...work,userQuote:quote,basis:{sources,assumptions:[]},authorization},{requireRoute:true});
  const q=w.remindAsk(id,'套用這次修改？',null,[],{kind:'authorization',brief:{background:'原本落在敵人腳下',proposal:quote},execution:work}).userQuestion;
  const query={writes:['src/preview.js'],authorization:'Q'+q.number};
  const before=w.checkWork(id,'W-001',query);
  assert.equal(before.selected.state,'pending');
  assert.equal(before.grants[0].state,'pending');
  assert.equal(w.checkWork(id,null,{writes:['src/other.js']}).total,0);
  assert.throws(()=>add([receipt.id]),/授權/);
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number:q.number,revision:q.revision,changes:[{index:0,action:'授權執行',text:''}]});
  const grant='Q'+q.number;
  assert.throws(()=>add(['R99999'],grant),/找不到完整交辦原文/);
  assert.equal(w.checkWork(id,null,query).selected.state,'approved');
  const later=w.receive(id,'落點是哪裡？');
  assert.equal(later.review.grants[0].id,grant);
  assert.equal(later.review.grants[0].state,'approved');
  assert.equal(w.checkWork(id,null,query).selected.checkFirst,later.id);
  assert.throws(()=>w.add(id,{authorization:grant},{requireRoute:true}),/核對後續交辦/);
  w.routeRequest(id,later.id,[],'已確認原範圍',true,[],w.requests(id,later.id).rows[0].check);
  assert.throws(()=>w.add(id,{authorization:grant,writes:['src/other.js']},{requireRoute:true}),/授權範圍不符/);
  const item=w.add(id,{authorization:grant,basis:{sources:[receipt.id],assumptions:[]}},{requireRoute:true});
  assert.equal(item.requirement,quote);
  assert.deepEqual(item.writes,work.writes);
  assert.equal(w.checkWork(id,null,query).selected.usedBy,item.id);
  assert.equal(w.checkWork(id).total,0);
  assert.deepEqual(item.basis.sources,[{id:receipt.id,text:quote}]);
  assert.equal(item.basis.grant.id,grant);
  assert.throws(()=>add([receipt.id],grant),/已使用此授權/);
});

test('Q80–83: discuss, revise and withdraw without granting project writes', t => {
  const f=fixture(t), id='run-test';
  f.root();
  const work={title:'移除寶石',requirement:'調整提示',acceptance:['保留存檔'],writes:['src/game.js']};
  const add=extra=>f.w.add(id,{...work,reason:'修改遊戲',...extra},{requireRoute:true});
  const ask=kind=>f.w.remindAsk(id,'提示怎麼寫？',null,[],{kind,brief:{background:'舊存檔',proposal:'存檔不支援'},...(kind==='authorization'?{execution:work}:{})}).userQuestion;
  const send=(action,text='')=>{
    const run=f.w.run(id), {number,revision}=run.userQuestion;
    return f.w.reviewFeedback(id,coordinatorEpoch(run),{number,revision,changes:[{index:0,action,text}]});
  };
  ask('discussion');
  send('回覆','舊存檔呢？');
  send('回覆','還要保留紀錄');
  assert.throws(()=>send('回答','好'),/無效/);
  f.w.reviewReply(id,'Q1','保留紀錄');
  f.w.remindWithdraw(id,'Q1','已釐清');
  assert.throws(()=>add(),/授權/);
  ask('clarification');
  f.w.reviewReply(id,'Q2','整理成單一方案',{kind:'proposal',brief:{background:'存檔',proposal:'保留舊檔'}});
  send('要求修改','縮短文字');
  f.w.reviewReply(id,'Q2','已縮短',{content:'存檔不支援'});
  send('採用');
  assert.throws(()=>add({authorization:'Q2'}),/授權/);
  ask('authorization');
  const retry=f.w.remindAsk(id,'提示怎麼寫？',null,[],{kind:'authorization',brief:{background:'舊存檔',proposal:'存檔不支援'},execution:work});
  assert.equal(retry.reused,true);
  assert.match(retry.next,/審查頁.*文字只能討論/);
  assert.throws(()=>f.w.remindAnswer(id,'A3: 授權執行'),/審查頁/);
  assert.throws(()=>send('授權執行','但先不要改'),/附帶/);
  assert.throws(()=>f.w.reviewReply(id,'Q3','擴大',{content:'改全部'}),/不可改寫/);
  send('授權執行');
  const authorization='Q3';
  assert.throws(()=>add({authorization,writes:['src']}),/授權/);
  assert.throws(()=>add({authorization,requirement:'刪除存檔'}),/授權/);
  assert.equal(add({authorization}).authorization,authorization);
  assert.throws(()=>add({authorization}),/授權/);
  assert.throws(()=>f.w.remindReopen(id),/已用於/);
});

test('question format, revisions and stale answers', t => {
  const f=fixture(t), id='run-test';
  f.root();
  const ask = fields=>f.w.remindAsk(id,'改嗎？',null,[],{brief:fields});
  assert.throws(()=>ask(),/background/);
  assert.throws(()=>ask({...brief,proposal:' '}),/proposal/);
  assert.throws(()=>ask({...brief,options:[{},{}]}),/effect/);
  assert.throws(()=>ask({...brief,options:[brief.options[0],brief.options[0]]}),/重複/);
  const q=ask(brief).userQuestion;
  assert.equal(q.number,1);
  const revision=q.revision;
  assert.throws(()=>f.w.reviewReply(id,'Q1','改題',{title:'新版'}),/background/);
  const updated=f.w.reviewReply(id,'Q1','補充原因',{title:'新版',brief:{...brief,proposal:'更改位置'}});
  assert.equal(updated.question,'新版');
  assert.equal(updated.parts[0].title,'新版');
  assert.equal(updated.brief.proposal,'更改位置');
  assert.match(updated.parts[0].log[0].text,/更新商店/);
  assert.throws(()=>f.w.reviewFeedback(id,coordinatorEpoch(f.w.run(id)),{number:1,revision,changes:[{index:0,action:'回答',text:'甲'}]}),/已更新/);
});

test('free replies stay open until an explicit decision and cannot clear revision requests', t => {
  const f=fixture(t), id='run-test';
  f.root();
  askReview(f.w,id,'採用嗎？');
  const current=()=>f.w.run(id).userQuestion;
  const send=(action,text)=>f.w.reviewFeedback(id,coordinatorEpoch(f.w.run(id)),{
    number:1,revision:current().revision,changes:[{index:0,action,text}]
  });
  assert.throws(()=>send('回覆','  '),/請填寫/);
  send('回覆','乙');
  assert.equal(current().parts[0].decision,undefined);
  assert.throws(()=>send('回答','乙'),/尚待回覆/);
  f.w.reviewReply(id,'Q1','收到，尚未決定');
  send('回覆','甲是什麼意思？');
  assert.equal(current().parts[0].waiting,'回覆');
  assert.equal(current().parts[0].decision,undefined);
  f.w.reviewReply(id,'Q1','甲是修改');
  send('要求修改','請補比較');
  send('回覆','比較放哪裡？');
  f.w.reviewReply(id,'Q1','會放在主文');
  assert.equal(current().parts[0].waiting,'修訂');
  f.w.reviewReply(id,'Q1','已更新',{brief:{...brief,proposal:'列出前後比較'}});
  send('回答','乙');
  assert.equal(current(),null);
});

for (const alias of [false,true]) test('review links result paths in prose and history, with isolated HTML assets'+(alias?' via project alias':''), async t => {
  const f=fixture(t), id='run-test';
  f.root();
  if (alias) {
    const physical=f.project+'-physical';
    fs.renameSync(f.project,physical);
    fs.symlinkSync(physical,f.project,process.platform==='win32'?'junction':'dir');
  }
  const dir=path.join(f.project,'results','漢 test'), assets=path.join(f.project,'public','assets');
  fs.mkdirSync(dir,{recursive:true}); fs.mkdirSync(assets,{recursive:true});
  const report=path.join(dir,'plan.md'), page=path.join(dir,'index.html'), other=path.join(f.project,'private.md');
  fs.writeFileSync(report,'# plan'); fs.writeFileSync(other,'private');
  fs.writeFileSync(page,'<img src="../../public/assets/test.png">');
  fs.writeFileSync(path.join(assets,'test.png'),'image');
  askReview(f.w,id,'審查',null,[],{brief:{...brief,proposal:'成品：\n'+page},items:[{title:'方案',content:'方案：'+report+'\n'+other}]});
  f.w.reviewReply(id,'Q1','補上成品',{content:'詳見附件',files:[page]});
  const run=f.w.run(id);
  const close=await startReviewServer(f.w,id,coordinatorEpoch(run));
  t.after(close);
  const url=new URL(reviewUrl(id,f.w.session));
  const headers={authorization:'Bearer '+url.hash.slice(1)};
  const read=async()=> (await (await fetch(url.origin+'/state',{headers})).json()).questions[0];
  const q=await read();
  assert.equal(q.refs.length,2);
  const md=q.refs.find(x=>x.raw===report), html=q.refs.find(x=>x.raw===page);
  assert.ok(q.items[0].log.some(l=>l.text.includes(report)));
  assert.equal(html.file.preview,q.items[0].files[0].preview);
  assert.equal(html.index,0);
  const link=url.origin+'/file/1/'+q.revision+'/-2/'+md.n;
  assert.equal((await fetch(link)).status,403);
  assert.equal(await (await fetch(link,{headers})).text(),'# plan');
  const preview=new URL(html.file.preview,url);
  const response=await fetch(preview);
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-security-policy'),/sandbox allow-scripts;/);
  assert.equal(await (await fetch(new URL('../../public/assets/test.png',preview))).text(),'image');
  assert.equal((await fetch(new URL('../../private.md',preview))).status,403);
  fs.appendFileSync(report,' updated');
  assert.equal((await fetch(link,{headers})).status,409);
  f.w.remindWithdraw(id,'Q1','已決定');
  assert.equal((await fetch(preview)).status,409);
});

test('review web saves decisions, retries notice, validates files, origin and revision', async t => {
  const f = fixture(t), id = 'run-test';
  f.root();
  const epoch = coordinatorEpoch(f.w.run(id));
  askReview(f.w, id, '審查', null, [], {kind:'report', items:[
    {title:'第一項', content:'內容', files:[f.proof]}, {title:'第二項'}
  ]});
  const close = await startReviewServer(f.w, id, epoch);
  try {
    assert.equal(reviewUrl(id, 'other'), null);
    const url = new URL(reviewUrl(id, f.w.session, 1));
    const headers = {authorization:'Bearer '+url.hash.slice(1), origin:url.origin, 'content-type':'application/json'};
    const read = async () => (await (await fetch(url.origin+'/state',{headers})).json()).questions[0];
    const page=await fetch(url);
    assert.equal(page.status,200);
    const html=await page.text();
    assert.match(html,/id="reply">回覆<.*id="decide">決定<.*id="withdraw">要求撤回</);
    assert.doesNotMatch(html,/id="extra"|收合回覆/);
    assert.match(html,/id="stale" role="alert"[\s\S]*id="composer"/);
    assert.match(html,/id="recovery"[\s\S]*查看未送出的草稿/);
    assert.match(html,/el.readOnly=true/);
    assert.match(html,/button\(nav,'Q'\+x.number/);
    assert.match(html,/tab.dataset.new=count/);
    assert.doesNotMatch(html,/id="news"|add\(tab,'span'/);
    assert.match(html,/展開全文/);
    assert.match(html,/line\('現況'[\s\S]*line\('建議'[\s\S]*line\('影響'/);
    assert.equal((await fetch(url.origin+'/state')).status,403);
    const send = (q, changes, h=headers) => fetch(url.origin+'/feedback',{method:'POST', headers:h,
      body:JSON.stringify({number:1, revision:q.revision, changes})});
    const q = await read(), done = {index:0, action:'結束研究'};
    assert.equal(await (await fetch(url.origin+'/file/1/'+q.revision+'/0/0',{headers})).text(),'reviewed evidence');
    assert.equal((await send(q,[done],{...headers,origin:'https://example.org'})).status,403);
    assert.equal((await send(q,[done,{index:1,action:'採用'}])).status,409);
    const remind = f.runtime.remind;
    f.runtime.remind = () => { throw Error('offline'); };
    const ask = {index:1,action:'要求補充',text:'補數字'};
    assert.equal((await send(q,[done],{...headers,'content-type':'text/plain'})).status,415);
    assert.deepEqual(await (await send(q,[done,ask],{...headers,'content-type':'application/json; charset=UTF-8'})).json(),{saved:true,notified:false});
    assert.equal((await send(q,[done])).status,409);
    const saved = new Workflow(f.w.session,f.runtime).run(id);
    assert.equal(saved.userQuestion.parts[0].decision,'結束研究');
    f.runtime.remind = remind;
    assert.equal(f.w.notifyFeedback(id,epoch),true);
    assert.equal(f.runtime.calls.at(-1).requestId,saved.feedback[0].id);
    assert.equal(f.w.notifyFeedback(id,epoch),false);
    const final = [{index:1,action:'結束研究'}];
    assert.equal((await send(await read(),final)).status,409);
    f.w.reviewReply(id,'Q1','已更新',{item:2,content:'數字'});
    const updated = await read();
    assert.equal(updated.items[1].version,2);
    assert.equal((await (await send(updated,final)).json()).notified,true);
    const empty = await (await fetch(url.origin+'/state',{headers})).json();
    assert.deepEqual(empty.questions,[]);
    assert.deepEqual(empty.feedback,[]);
    assert.equal(f.w.run(id).answeredQuestions[0].number,1);
    assert.equal(f.w.run(id).userQuestion,null);
    f.w.remindReopen(id);
    assert.equal((await read()).number,1);
    assert.equal((await send(updated,final)).status,409);
    fs.writeFileSync(f.proof,'changed');
    assert.equal((await send(await read(),[done])).status,409);
  } finally { close(); }
  assert.equal(reviewUrl(id,f.w.session),null);
});

test('review web relay opens a private link, retries saved feedback and removes link on shutdown', async t => {
  const f = fixture(t), id = 'run-test', controller = new AbortController();
  f.root();
  const q = askReview(f.w, id, 'Approve?').userQuestion;
  const epoch = coordinatorEpoch(f.w.run(id));
  f.w.reviewFeedback(id, epoch, {number:1,revision:q.revision,changes:[{index:0,action:'提問',text:'Why?'}]});
  assert.throws(()=>f.w.remindAnswer(id,'A1: yes'), /待回覆/);
  const polling = runRelay(f.w,id,{review:true,signal:controller.signal,interval:1,remindInterval:0,output:()=>{}});
  try {
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.ok(reviewUrl(id,f.w.session));
    assert.ok(f.w.run(id).feedback[0].sentAt);
    f.w.reviewReply(id,'Q1','Reason');
    assert.equal(f.w.remindAnswer(id,'A1: yes').answer,'yes');
  } finally { controller.abort(); await polling; }
  assert.equal(reviewUrl(id,f.w.session),null);
});

test('review web resolves registered sibling documents and rejects unlisted or changed files', async t => {
  const f=fixture(t), id='run-test';
  f.root();
  const report=path.join(f.dir,'report.md'), doc=path.join(f.dir,'detail.md');
  fs.writeFileSync(report,'[Detail](detail.md#title)');
  fs.writeFileSync(doc,'# Title');
  const q=askReview(f.w, id,'Review',report).userQuestion;
  const close=await startReviewServer(f.w,id,coordinatorEpoch(f.w.run(id)));
  try {
    const url=new URL(reviewUrl(id,f.w.session));
    const get=name=>fetch(url.origin+'/file/1/'+q.revision+'/-1/0/'+name,{headers:{authorization:'Bearer '+url.hash.slice(1)}});
    assert.equal((await get('detail.md')).status,409);
    askReview(f.w, id,'Detail',doc);
    assert.equal(await (await get('detail.md')).text(),'# Title');
    fs.mkdirSync(path.join(f.dir,'資料'));
    const nested=path.join(f.dir,'資料','test.json');
    fs.writeFileSync(nested,'{"ok":true}');
    const ref=encodeURIComponent('資料/test.json');
    assert.equal((await get(ref)).status,409);
    askReview(f.w, id,'Evidence',null,[],{items:[{title:'Evidence',files:[nested]}]});
    const evidence=await get(ref);
    assert.match(evidence.headers.get('content-type'),/^text\/plain/);
    assert.equal(await evidence.text(),'{"ok":true}');
    assert.equal((await get(encodeURIComponent('資料/../detail.md'))).status,403);
    assert.equal((await get('%zz')).status,400);
    assert.equal((await get('..%2Fdetail.md')).status,403);
    fs.writeFileSync(doc,'# Updated');
    assert.equal((await get('detail.md')).status,409);
  } finally {close();}
});

test('review web only serves linked, unchanged operation files from the report work', async t => {
  const f=fixture(t), id='run-test';
  f.root();
  const root=fs.mkdtempSync(path.join(f.dir,'report-'));
  const report=path.join(root,'report.md'), doc=path.join(root,'audit','proof.md');
  fs.mkdirSync(path.dirname(doc));
  fs.writeFileSync(report,'[Evidence](audit/proof.md)');
  fs.writeFileSync(doc,'verified');
  const q=askReview(f.w, id,'Review',report).userQuestion;
  const run=f.w.run(id);
  const alias=path.join(f.dir,'alias');
  fs.symlinkSync(path.dirname(report),alias,process.platform==='win32'?'junction':'dir');
  const result=file=>({files:[{file:path.join(alias,path.relative(root,file)),digest:fileDigest(file)}]});
  run.operations={
    report:{work:'W-001',result:result(report)},
    proof:{work:'W-002',result:result(doc)},
    other:{work:'W-001',result:result(f.proof)}
  };
  f.w.run=()=>run;
  const close=await startReviewServer(f.w,id,coordinatorEpoch(run));
  try {
    const url=new URL(reviewUrl(id,f.w.session));
    const get=name=>fetch(url.origin+'/file/1/'+q.revision+'/-1/0/'+encodeURIComponent(name),
      {headers:{authorization:'Bearer '+url.hash.slice(1)}});
    assert.equal((await get('audit/proof.md')).status,409);
    run.operations.proof.work='W-001';
    assert.equal(await (await get('audit/proof.md')).text(),'verified');
    assert.equal((await get('proof.txt')).status,409);
    fs.writeFileSync(doc,'changed');
    assert.equal((await get('audit/proof.md')).status,409);
  } finally {close();}
});

test('review worker serves HTTP while the relay thread is synchronously blocked', async t => {
  const f=fixture(t);
  const {startReviewWorker}=await import('../src/review-server.mjs');
  const close=await startReviewWorker(f.w.session,'run-test',null,assert.fail);
  try {
    const origin=new URL(reviewUrl('run-test',f.w.session)).origin;
    // The child must finish before this thread can service any requests.
    const child=spawnSync(process.execPath,['-e',
      'fetch(process.argv[1]).then(r=>r.text()).then(html=>console.log(html.includes("Edict")))',origin],
      {encoding:'utf8',timeout:5000});
    assert.equal(child.stdout?.trim(),'true',child.error?.message || child.stderr);
  } finally { await close(); }
});

test('swap scan reads one snapshot for members without pending swaps', () => {
  let reads=0;
  const members=Object.fromEntries(Array.from({length:271},(_,id)=>[id,{id}]));
  assert.deepEqual(Workflow.prototype.swapDue.call({run(){reads++;return {members};}},'test'),[]);
  assert.equal(reads,1);
});

test('intake survives restart and partial routing without exposing prompts to agents or the board', t => {
  const f = fixture(t), run = 'run-test';
  f.root();
  assert.equal(f.w.receive(run, 'You have 1 orchestration message. Run orca orchestration check'), null);
  const prompt = '查 Starglade，整理採用選項，再比較成本';
  const { id } = f.w.receive(run, 'You have 1 orchestration message. Run `orca orchestration check --run run_x --terminal term_x`.\r\n' + prompt);
  const reopened = new Workflow('codex:workflow', f.runtime);
  assert.equal(reopened.requests(run).rows[0].text, prompt);
  assert.equal(briefOf(workflowBoard('codex:workflow', run)[0]).requestCount, 1);
  assert.doesNotMatch(JSON.stringify(workflowBoard('codex:workflow', run)), /Starglade/);
  f.as(f.bingbu);
  assert.throws(() => reopened.requests(run), /太子/);
  assert.throws(() => reopened.receive(run, 'test'), /太子/);
  assert.throws(() => reopened.routeRequest(run, id, [], 'done', true), /太子/);
  assert.doesNotMatch(JSON.stringify(reopened.show(run, undefined, { full: true })), /Starglade/);
  f.root();
  reopened.routeRequest(run, id, ['W-001']);
  assert.throws(() => reopened.routeRequest(run, id, ['Q99'], 'done', true), /找不到/);
  assert.throws(() => reopened.routeRequest(run, id, [], '', true), /處理結果/);
  assert.deepEqual(reopened.requests(run, id).rows[0].links, ['W-001']);
  askReview(reopened, run, '要採用哪些？');
  assert.deepEqual(reopened.routeRequest(run, id, ['Q1'], '已交付比較，採用待決定', true, [{part:1,link:'W-001'},{part:2,link:'Q1'},{part:3,link:'W-001'}],['W-001']).links, ['W-001', 'Q1']);
  assert.equal(reopened.requests(run).total, 0);
  assert.equal(reopened.run(run).userQuestion.number, 1);
  reopened.receive(run, 'A1: 甲');
  reopened.remindAnswer(run, 'A1: 甲');
  assert.equal(reopened.requests(run).total, 0);
  const next = reopened.receive(run, '檢查並修正');
  reopened.add(run, { title: '檢查', requirement: '檢查', acceptance: ['報告'], userQuote: '檢查並修正' });
  assert.deepEqual(reopened.requests(run, next.id).rows[0].links, ['W-002']);
  assert.throws(() => reopened.routeRequest(run, id, [], 'again', true), /找不到/);
});

test('intake works through Codex stdin and Claude CLI with a simulated Orca owner', t => {
  const f = fixture(t);
  f.root();
  const preload = path.join(f.dir, 'owner.cjs');
  fs.writeFileSync(preload, `if (process.argv.includes('run-current')) {
    if (process.env.EDICT_INCOMING_TEXT) process.exit(1);
    console.log(JSON.stringify({ok:true,result:{run:{id:'run-test'}}})); process.exit(0);
  }`);
  const invoke = (args, input, env = {}) => {
    const result = spawnSync(process.execPath, args, { input, encoding: 'utf8',
      env: { ...process.env, EDICT_AUTO_RELAY: '0', ORCA_CLI_COMMAND: process.execPath,
        NODE_OPTIONS: '--require ' + JSON.stringify(preload), ...env } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  };
  const send = prompt => invoke(['scripts/codex-coordinator.mjs', 'receive'],
    JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'workflow', prompt }));
  assert.match(send('You have 1 orchestration message. Run orca orchestration check').hookSpecificOutput.additionalContext,/不回覆使用者/);
  assert.match(send('You have 2 new orchestration messages.\nfirst').hookSpecificOutput.additionalContext, /已收件 R/);
  const cli = ['skills/edict/scripts/edict.mjs', 'remind'];
  const run = ['--session', 'codex:workflow', '--run', 'run-test'];
  const check=invoke(['skills/edict/scripts/edict.mjs','work','check',...run,'--page','1','--work','W-001','--spec-file','-'],JSON.stringify({writes:['outside/preview.js']}));
  assert.equal(check.work,'W-001');
  assert.deepEqual(check.outsideWrites,['outside/preview.js']);
  const received = invoke([...cli, 'receive', ...run], '', { EDICT_INCOMING_TEXT: 'second' });
  assert.equal(received.pending, 2);
  assert.deepEqual(invoke([...cli, 'requests', ...run]).rows.map(r => r.text), ['first', 'second']);
  assert.equal(invoke([...cli, 'resolve', ...run, '--id', received.id, '--links', 'W-001', '--reason', 'registered','--spec-file','-'],JSON.stringify({keep:['W-001']})).pending, 1);
  const multi = invoke([...cli,'receive',...run],'',{EDICT_INCOMING_TEXT:'Fix X AND fix Y, add regression tests for both'});
  const args = [...run,'--id',multi.id,'--spec-file','-'];
  invoke([...cli,'link',...args],JSON.stringify({coverage:[{part:1,link:'W-001'}]}));
  const row = invoke([...cli,'requests',...run,'--id',multi.id]).rows[0];
  assert.equal(row.parts[0].outcome.link,'W-001');
  assert.equal(row.parts.filter(p=>!p.outcome).length,2);
  assert.equal(invoke([...cli,'resolve',...args,'--reason','all tracked'],JSON.stringify({keep:['W-001'],coverage:[{part:2,link:'W-001'},{part:3,result:'verified'}]})).pending,1);
});

test('a source follow-up stays whole and malformed coverage identifies pending parts', async t => {
  const f=fixture(t), run='run-test';
  f.root();
  const question='即使是中書的摘要，他有寫成那樣嗎?';
  const {intakeContext}=await import('../skills/edict/hooks/output.js');
  const receipt=f.w.receive(run,question);
  assert.match(intakeContext(receipt,question),/先讀所指原文/);
  const {id}=receipt;
  const row=f.w.requests(run,id).rows[0];
  assert.deepEqual(row.parts,[{text:question}]);
  assert.equal(f.w.routeRequest(run,id,[],'已核對原文',true,[],row.check).pending,0);
  const multi=f.w.receive(run,'更新文件，補測試');
  assert.match(intakeContext(multi,'更新文件，補測試'),/派工前.*共 2 項.*part:1,link/);
  assert.throws(()=>f.w.routeRequest(run,multi.id,[],'已答',true),/待核對 1、2.*"part":1/);
  f.w.routeRequest(run,multi.id,[],'',false,[{part:1,result:'完成文件'}]);
  assert.throws(()=>f.w.routeRequest(run,multi.id,[],'已答',true,[{item:2}]),/待核對 2.*"part":2/);
});

test('intake masks credentials and paginates without deduplicating repeated instructions', t => {
  const f = fixture(t), run = 'run-test';
  f.root();
  f.w.receive(run, 'token=test-example-only');
  for (let i = 0; i < 10; i++) f.w.receive(run, '繼續');
  const { rows, total } = f.w.requests(run);
  assert.equal(total, 11);
  assert.equal(rows.length, 10);
  assert.equal(rows[0].text, '<REDACTED>');
  assert.equal(f.w.requests(run, undefined, 2).rows.length, 1);
});

function relayFixture(t, { work = 'W-001', kind = 'handoff' } = {}) {
  const f = fixture(t);
  f.as(f.zhongshu);
  f.runtime.send = () => { throw Object.assign(new Error('owner required'), { code: 'consumer_fenced' }); };
  const first = f.w.message('run-test', f.menxia.id, work, 'Literal body\n中文 $() `text`', undefined, 1, kind);
  f.root();
  return { ...f, first };
}

function blockWorkflowCommit(t) {
  const file=path.join(process.env.EDICT_HOME,'workflow.lock'),now=Date.now;let ticks=0;
  fs.writeFileSync(file,JSON.stringify({pid:process.pid,host:os.hostname(),nonce:'live-holder'}));
  // Advance the bounded waiter without spending 30 seconds on each injected contention case.
  t.mock.method(Date,'now',()=>fs.existsSync(file)?++ticks*31_000:now());
  return ()=>fs.unlinkSync(file);
}

test('a live workflow holder can release after the old one-second deadline',async t=>{
  const f=fixture(t),lock=path.join(process.env.EDICT_HOME,'workflow.lock');
  const holder=new Worker(`const {workerData,parentPort}=require('node:worker_threads');const fs=require('node:fs'),os=require('node:os');fs.writeFileSync(workerData,JSON.stringify({pid:process.pid,host:os.hostname(),nonce:'holder'}));parentPort.postMessage('ready');setTimeout(()=>fs.unlinkSync(workerData),1250);`,{eval:true,workerData:lock});
  await new Promise((resolve,reject)=>{holder.once('message',resolve);holder.once('error',reject);});
  const started=performance.now();
  f.root();f.w.add('run-test',{id:'waited',title:'waited',requirement:'preserve holder',reads:[],writes:[],acceptance:['accepted']});
  assert.ok(performance.now()-started>=1000);
  assert.ok(f.w.run('run-test').items.waited);
  await new Promise((resolve,reject)=>{holder.once('exit',code=>code===0?resolve():reject(Error('holder failed')));});
});

test('admission lock failure makes no native call and creates no new operation',t=>{
  const f=fixture(t),before=f.runtime.calls.length,ops=Object.keys(f.w.run('run-test').operations);
  const release=blockWorkflowCommit(t);
  assert.throws(()=>f.launch(),{code:'EDICT_LOCK_BUSY'});
  assert.equal(f.runtime.calls.length,before);
  assert.deepEqual(Object.keys(f.w.run('run-test').operations),ops);
  release();
});

test('a native start receipt survives post-effect lock failure and binds a restarted worker view',t=>{
  const f=fixture(t),before=f.runtime.calls.length;let release,operation;
  f.runtime.onStart=()=>{
    const disk=JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8'));
    operation=Object.values(disk.runs['run-test'].operations).at(-1);
    assert.equal(operation.state,'submitted');
    const witnesses=fs.readdirSync(path.join(process.env.EDICT_HOME,'workflow-receipts')).map(name=>JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow-receipts',name),'utf8')));
    assert.ok(witnesses.some(x=>x.status==='pending'&&x.requestId===operation.requestId));
    release=blockWorkflowCommit(t);
  };
  assert.throws(()=>f.launch(),{code:'EDICT_LOCK_BUSY'});
  const fresh=new Workflow('codex:workflow',f.runtime),member=fresh.run('run-test').members[operation.memberId];
  assert.ok(member.dispatchId);
  f.as(member);assert.equal(fresh.show('run-test').id,'run-test');
  const disk=JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8'));
  assert.equal(disk.runs['run-test'].operations[operation.id].state,'submitted');
  release();f.root();f.w.add('run-test',{id:'flush',title:'flush',requirement:'flush receipt',reads:[],writes:[],acceptance:['bound']});
  const saved=JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8')).runs['run-test'];
  assert.equal(saved.operations[operation.id].state,'accepted');
  assert.equal(saved.members[member.id].dispatchId,member.dispatchId);
  assert.equal(f.runtime.calls.length,before+1);
  assert.deepEqual(fs.readdirSync(path.join(process.env.EDICT_HOME,'workflow-receipts')),[]);
});

test('continuation acceptance remains durable if the receipt commit cannot acquire the lock',t=>{
  const f=fixture(t);f.root();let release,sends=0;
  f.runtime.send=()=>{sends++;release=blockWorkflowCommit(t);return {dispatchId:'journal-follow',taskId:'journal-task',runId:'run-test'};};
  assert.throws(()=>f.w.message('run-test',f.zhongshu.id,undefined,'Continue planning'),{code:'EDICT_LOCK_BUSY'});
  const fresh=new Workflow('codex:workflow',f.runtime),run=fresh.run('run-test'),op=Object.values(run.operations).at(-1);
  assert.equal(op.state,'accepted');
  assert.equal(run.members[f.zhongshu.id].dispatchId,'journal-follow');
  assert.equal(run.messages.find(x=>x.id===op.id).state,'delivered');
  f.as(run.members[f.zhongshu.id]);assert.equal(fresh.show('run-test').id,'run-test');
  release();f.root();f.runtime.request=()=>({state:'absent'});f.w.recover('run-test',op.id);
  assert.equal(sends,1);
});

test('a failed atomic main-file commit retains the native receipt for the next transaction',t=>{
  const f=fixture(t),rename=fs.renameSync;let started=false,failCommit=true;
  f.runtime.onStart=()=>{started=true;};
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(started&&failCommit&&String(to)===path.join(process.env.EDICT_HOME,'workflow.json'))throw Object.assign(new Error('injected commit failure'),{code:'EIO'});
    return rename(from,to);
  });
  assert.throws(()=>f.launch(),{code:'EIO'});
  const op=Object.values(new Workflow('codex:workflow',f.runtime).run('run-test').operations).at(-1);
  assert.equal(op.state,'accepted');assert.ok(op.dispatchId);
  failCommit=false;f.root();f.w.add('run-test',{id:'after-write-failure',title:'flush',requirement:'retain receipt',reads:[],writes:[],acceptance:['bound']});
  const saved=JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8')).runs['run-test'];
  assert.equal(saved.operations[op.id].dispatchId,op.dispatchId);
});

test('a reader retries if another transaction commits and acknowledges its receipt mid-read',t=>{
  const f=fixture(t);let release;
  f.runtime.onStart=()=>{release=blockWorkflowCommit(t);};
  assert.throws(()=>f.launch(),{code:'EDICT_LOCK_BUSY'});release();f.root();
  const read=fs.readFileSync;let committed=false;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    const text=read(file,...args);
    if(!committed&&String(file)===path.join(process.env.EDICT_HOME,'workflow.json')) {
      committed=true;
      f.w.add('run-test',{id:'concurrent-ack',title:'flush',requirement:'commit while reader holds old bytes',reads:[],writes:[],acceptance:['bound']});
    }
    return text;
  });
  const op=Object.values(new Workflow('codex:workflow',f.runtime).run('run-test').operations).findLast(x=>x.position==='executor');
  assert.equal(op.state,'accepted');assert.ok(op.dispatchId);assert.equal(committed,true);
});

test('a reader does not reparse an unchanged snapshot when a backup hard link changes ctime',t=>{
  const f=fixture(t),file=path.join(process.env.EDICT_HOME,'workflow.json'),read=fs.readFileSync;let reads=0;
  t.mock.method(fs,'readFileSync',(target,...args)=>{
    const text=read(target,...args);
    if(String(target)===file&&++reads===1)fs.linkSync(file,path.join(f.dir,'concurrent-backup.json'));
    return text;
  });
  assert.equal(f.w.run('run-test').id,'run-test');
  assert.equal(reads,1);
});

test('forward acceptance and original-message bookkeeping survive a failed receipt commit',t=>{
  const f=relayFixture(t);let release,sends=0;
  f.runtime.send=()=>{sends++;release=blockWorkflowCommit(t);return {messageId:'journal-forward'};};
  assert.throws(()=>f.w.forward('run-test',f.first.messageId),{code:'EDICT_LOCK_BUSY'});
  const run=new Workflow('codex:workflow',f.runtime).run('run-test');
  assert.equal(run.messages.find(x=>x.id===f.first.messageId).state,'delivered');
  assert.equal(run.operations[f.first.messageId].state,'forwarded');
  assert.equal(sends,1);release();
});

test('a retained raw receipt never downgrades an already normalized acceptance on replay',t=>{
  const f=fixture(t);f.root();let release;
  f.runtime.send=()=>{release=blockWorkflowCommit(t);return {messageId:'raw-message',to_handle:'dispatch:unused'};};
  assert.throws(()=>f.w.message('run-test',f.zhongshu.id,undefined,'Continue planning'),{code:'EDICT_LOCK_BUSY'});
  release();
  f.runtime.request=()=>({state:'completed',receipt:{dispatchId:'normalized-follow',taskId:'normalized-task',runId:'run-test'}});
  const op=Object.values(f.w.run('run-test').operations).at(-1),unlink=fs.unlinkSync;
  t.mock.method(fs,'unlinkSync',file=>{if(String(file).includes('workflow-receipts')&&JSON.parse(fs.readFileSync(file,'utf8')).phase!==1)throw Object.assign(new Error('busy'),{code:'EBUSY'});return unlink(file);});
  f.w.recover('run-test',op.id);
  assert.equal(f.w.run('run-test').operations[op.id].state,'accepted');
  assert.equal(f.w.run('run-test').members[f.zhongshu.id].dispatchId,'normalized-follow');
});

test('sync skips empty stop writes and repeated full-file reads for unchanged presentations',t=>{
  const f=fixture(t);f.root();f.w.sync('run-test');
  let reads=0,writes=0;const read=fs.readFileSync,write=fs.writeSync;
  t.mock.method(fs,'readFileSync',(file,...args)=>{if(String(file)===path.join(process.env.EDICT_HOME,'workflow.json'))reads++;return read(file,...args);});
  t.mock.method(fs,'writeSync',(...args)=>{writes++;return write(...args);});
  f.w.sync('run-test');
  assert.ok(reads<=5,`full workflow reads: ${reads}`);
  assert.equal(writes,1);
});

function retainNativeReceipts(t) {
  const unlink=fs.unlinkSync;
  t.mock.method(fs,'unlinkSync',file=>{
    if(String(file).includes('workflow-receipts'))throw Object.assign(new Error('busy'),{code:'EBUSY'});
    return unlink(file);
  });
}

test('EBUSY on a refused continuation receipt cannot restore a stale result after a later commit',t=>{
  const f=fixture(t),started=f.launch(),file=path.join(f.project,'src/result.txt');
  fs.writeFileSync(file,'v1');f.as(started.member);
  const v1=f.w.result('run-test',started.operation.id,{files:[file]}).result;
  f.runtime.rows.find(x=>x.dispatchId===started.member.dispatchId).state='succeeded';
  f.root();f.w.sync('run-test');f.as(f.bingbu);retainNativeReceipts(t);
  f.runtime.send=()=>{throw Object.assign(new Error('refused'),{receipt:{ok:false,error:{data:{effectsApplied:false,spawn:{processStarted:false}}}}});};
  assert.throws(()=>f.w.message('run-test',started.member.id,'W-001','Repair',undefined,1),/refused/);
  assert.equal(f.w.run('run-test').items['W-001'].result.digest,v1.digest);
  const disk=JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8'));
  const retained=fs.readdirSync(path.join(process.env.EDICT_HOME,'workflow-receipts'));
  assert.ok(retained.length);for(const id of retained)assert.equal(disk.appliedNativeReceipts[id],true);
  fs.writeFileSync(file,'v2');f.as(started.member);
  const v2=f.w.result('run-test',started.operation.id,{files:[file]}).result;
  assert.notEqual(v2.digest,v1.digest);
  for(let i=0;i<2;i++)assert.equal(new Workflow('codex:workflow',f.runtime).run('run-test').items['W-001'].result.digest,v2.digest);
  f.root();f.add('flush-v2');
  assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8')).runs['run-test'].items['W-001'].result.digest,v2.digest);
});

test('EBUSY on a refused forward receipt cannot reset a later delivered original message',t=>{
  const f=relayFixture(t);retainNativeReceipts(t);
  f.runtime.send=()=>{throw Object.assign(new Error('refused'),{receipt:{ok:false,error:{data:{effectsApplied:false,spawn:{processStarted:false}}}}});};
  assert.throws(()=>f.w.forward('run-test',f.first.messageId),/refused/);
  f.runtime.send=()=>({messageId:'second-forward'});
  assert.equal(f.w.forward('run-test',f.first.messageId).confirmed,true);
  f.add('flush-forward');
  const run=new Workflow('codex:workflow',f.runtime).run('run-test');
  assert.equal(run.messages.find(x=>x.id===f.first.messageId).state,'delivered');
  assert.equal(run.operations[f.first.messageId].state,'forwarded');
});

test('EBUSY on a phase-one replacement receipt cannot clear a newer result',t=>{
  const f=fixture(t),started=f.launch();
  f.runtime.rows.find(x=>x.dispatchId===started.member.dispatchId).state='succeeded';
  f.root();f.w.sync('run-test');f.as(f.bingbu);retainNativeReceipts(t);
  const replacement=f.w.replace('run-test',started.member.id,{spec:'Continue implementation',generation:1});
  const file=path.join(f.project,'src/result.txt');fs.writeFileSync(file,'replacement-result');f.as(replacement.member);
  const result=f.w.result('run-test',replacement.operation.id,{files:[file]}).result;
  f.root();f.add('flush-replacement');
  assert.equal(new Workflow('codex:workflow',f.runtime).run('run-test').items['W-001'].result.digest,result.digest);
  const disk=JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8'));
  assert.equal(disk.runs['run-test'].items['W-001'].result.digest,result.digest);
});

test('committed receipt markers skip file reads and are pruned after successful cleanup',t=>{
  const f=fixture(t);retainNativeReceipts(t);f.root();
  f.w.message('run-test',f.zhongshu.id,undefined,'Continue planning');
  const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
    if(String(file).includes('workflow-receipts'))assert.fail('already applied sidecar must not be parsed again');
    return read(file,...args);
  });
  assert.doesNotThrow(()=>f.w.run('run-test'));
  t.mock.restoreAll();f.add('cleanup-receipts');f.add('prune-markers');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME,'workflow.json'),'utf8')).appliedNativeReceipts,{});
});

test('malformed native sidecars are quarantined without blocking valid receipts or workflow reads',t=>{
  const f=fixture(t),bad=saveNativeReceipt({kind:'message',session:'codex:workflow'},{status:'error'});
  const broken=saveNativeReceipt({kind:'message',session:'codex:workflow'},{status:'pending'});
  const invalidTime=saveNativeReceipt({kind:'message',session:'codex:workflow',at:0},{status:'returned',receipt:{messageId:'bad-time'}});
  fs.writeFileSync(broken,'{broken');
  const started=f.launch();
  assert.equal(f.w.run('run-test').members[started.member.id].dispatchId,started.member.dispatchId);
  assert.equal(fs.existsSync(bad),false);assert.equal(fs.existsSync(broken),false);assert.equal(fs.existsSync(invalidTime),false);
  const quarantined=fs.readdirSync(path.join(process.env.EDICT_HOME,'workflow-receipts','quarantine'));
  assert.equal(quarantined.length,3);
  assert.ok(quarantined.every(name=>name.endsWith('.malformed')));
});

test('a blocked quarantine rename does not prevent reading the main workflow',t=>{
  const f=fixture(t),bad=saveNativeReceipt({kind:'message',session:'codex:workflow'},{status:'error'}),rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(from,to)=>{if(from===bad)throw Object.assign(new Error('busy'),{code:'EBUSY'});return rename(from,to);});
  assert.doesNotThrow(()=>f.w.run('run-test'));assert.equal(fs.existsSync(bad),true);
});

test('only pending witnesses from proven dead local processes are quarantined as unconfirmed',t=>{
  fixture(t);
  const context={kind:'start',session:'codex:workflow'},kill=process.kill;
  const dead=saveNativeReceipt({...context,owner:{pid:999999,host:os.hostname()}},{status:'pending'});
  const live=saveNativeReceipt(context,{status:'pending'});
  const remote=saveNativeReceipt({...context,owner:{pid:999999,host:'other-host'}},{status:'pending'});
  const legacy=saveNativeReceipt({...context,owner:undefined},{status:'pending'});
  const inaccessible=saveNativeReceipt({...context,owner:{pid:999998,host:os.hostname()}},{status:'pending'});
  t.mock.method(process,'kill',(pid,...args)=>{
    if(pid===999999)throw Object.assign(new Error('dead'),{code:'ESRCH'});
    if(pid===999998)throw Object.assign(new Error('unverifiable'),{code:'EPERM'});
    return kill(pid,...args);
  });
  assert.deepEqual(nativeReceipts(),[]);
  assert.equal(fs.existsSync(dead),false);
  for(const file of [live,remote,legacy,inaccessible])assert.equal(fs.existsSync(file),true);
  const quarantine=path.join(process.env.EDICT_HOME,'workflow-receipts','quarantine');
  const names=fs.readdirSync(quarantine);assert.equal(names.length,1);
  assert.ok(names[0].endsWith('.pending-unconfirmed'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(quarantine,names[0]),'utf8')).status,'pending');
});

for(const receipt of [null,undefined,'invalid-receipt']) {
  test(`an incomplete journaled native response remains unknown without blocking later reads: ${String(receipt)}`,t=>{
    const f=fixture(t);f.runtime.start=()=>receipt;
    assert.equal(f.launch().confirmed,false);
    assert.equal(Object.values(f.w.run('run-test').operations).at(-1).state,'unknown');
    assert.doesNotThrow(()=>new Workflow('codex:workflow',f.runtime).run('run-test'));
  });
}

test('relay forwards owner-required verbatim once and converges existing operation states outside the lock', t => {
  const f = relayFixture(t);
  let sends = 0;
  f.runtime.send = (runId, dispatchId, body) => {
    assert.equal(fs.existsSync(path.join(process.env.EDICT_HOME, 'workflow.lock')), false);
    assert.equal(body, 'Literal body\n中文 $() `text`');
    // Another relay process observing the durable admission must not send again.
    const [inFlight] = new Workflow('codex:workflow', f.runtime).relay('run-test');
    assert.equal(inFlight.state, 'unknown');
    assert.equal(inFlight.skipped, true);
    sends++;
    return { dispatchId: 'relay-follow', taskId: 'relay-task', runId, messageId: 'native-relay' };
  };
  const [row] = f.w.relay('run-test');
  assert.equal(row.state, 'delivered');
  assert.equal(row.nativeMessageId, 'native-relay');
  assert.equal(row.manualRequired, false);
  const saved = f.w.run('run-test');
  assert.equal(saved.messages.find(x => x.id === f.first.messageId).forwardedBy, row.forwardedMessageId);
  assert.equal(saved.operations[f.first.messageId].state, 'forwarded');
  assert.equal(saved.members[f.menxia.id].dispatchId, 'relay-follow');
  assert.deepEqual(new Workflow('codex:workflow', f.runtime).relay('run-test'), []);
  assert.equal(sends, 1);
});

test('relay refuses a non-owner without writing workflow or log', async t => {
  const f = relayFixture(t), file = path.join(process.env.EDICT_HOME, 'workflow.json');
  const before = fs.readFileSync(file, 'utf8'), log = path.join(f.dir, 'refused.jsonl');
  f.as(f.zhongshu);
  assert.throws(() => f.w.relay('run-test'), /owner/);
  await assert.rejects(runRelay(f.w, 'run-test', { once: true, log }), /owner/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.existsSync(log), false);
});

for (const state of ['refused', 'unknown']) test(`relay records ${state} and never resends across rounds or restart`, t => {
  const f = relayFixture(t);
  let sends = 0;
  f.runtime.send = () => {
    sends++;
    const receipt = state === 'refused' ? { ok: false, error: { data: { effectsApplied: false, spawn: { processStarted: false } } } } : undefined;
    throw Object.assign(new Error('relay delivery failure'), { receipt });
  };
  const [row] = f.w.relay('run-test');
  assert.equal(row.state, state);
  assert.equal(row.manualRequired, true);
  assert.equal(row.error, 'relay delivery failure');
  const saved = f.w.run('run-test').messages.find(x => x.id === f.first.messageId);
  assert.equal(saved.state, state === 'refused' ? 'owner-required' : 'forwarding');
  assert.ok(saved.relayAttempt.forwardedMessageId);
  assert.equal(f.w.relay('run-test')[0].manualRequired, true);
  assert.equal(new Workflow('codex:workflow', f.runtime).relay('run-test')[0].skipped, true);
  assert.equal(sends, 1);
});

test('relay records admission refusal without changing original state and does not retry', t => {
  const f = relayFixture(t);
  f.w.control('run-test', 'pause');
  const [row] = f.w.relay('run-test');
  assert.equal(row.state, 'refused');
  assert.equal(row.forwardedMessageId, null);
  assert.equal(row.originalState, 'owner-required');
  assert.match(row.error, /暫停/);
  f.w.control('run-test', 'resume');
  f.runtime.send = () => assert.fail('must not retry admission failure');
  assert.equal(f.w.relay('run-test')[0].skipped, true);
});

test('relay preserves report kind after off and accepts messages without a work scope', t => {
  const f = relayFixture(t, { work: undefined, kind: 'report' });
  // Exercise a truly unscoped message, separate from the fixture default.
  f.as(f.zhongshu);
  const first = f.w.message('run-test', f.menxia.id, undefined, 'Unscoped report', undefined, undefined, 'report');
  f.root(); deactivate('codex:workflow');
  f.runtime.send = () => ({ messageId: 'report-native' });
  const rows = f.w.relay('run-test');
  assert.ok(rows.every(x => x.state === 'delivered'));
  const forwarded = f.w.run('run-test').messages.find(x => x.forwardOf === first.messageId);
  assert.equal(forwarded.kind, 'report');
  assert.equal(forwarded.body, 'Unscoped report');
});

test('performance links committed launches and forwarded messages without recording bodies', async t => {
  const f = relayFixture(t), home = process.env.EDICT_HOME, options = { run: 'run-test' };
  f.as(f.bingbu);
  await measure(home, 'delegate', options, () => { f.launch(); return 0; });
  f.as(f.zhongshu);
  await measure(home, 'team send', options, () => {
    f.w.message('run-test', f.menxia.id, 'W-001', 'Private second message', undefined, 1, 'handoff');
    return 0;
  });
  f.root();
  f.runtime.send = (run, dispatch, body, requestId) => ({ messageId: 'logged-native-' + requestId });
  await measure(home, 'relay', options, () => runRelay(f.w, options.run, { once: true, remindInterval: 0, output() {} }));
  const { commands, timeline } = report(home, options.run);
  assert.equal(commands.length, 3);
  assert.ok(commands.every(c => c.reads > 0 && c.writes > 0 && c.heldMs > 0));
  assert.equal(timeline.filter(e => e.type === 'dispatch' && e.role === 'bingbu').length, 1);
  assert.ok(timeline.some(e => e.type === 'dispatch' && e.confirmationMs >= 0));
  const forward = timeline.find(e => e.type === 'forwarding' && e.queueMs >= 0);
  assert.ok(forward.message);
  assert.equal(timeline.filter(e => e.message === forward.message && e.type === 'delivered').length, 1, JSON.stringify(timeline));
  assert.doesNotMatch(JSON.stringify(timeline), /Literal body|Private second message|logged-native|W-001|dispatch-|run-test/);
  assert.deepEqual(report(home, 'other').commands, []);
});

test('relay --once exits after one round and appends parseable results to its log', async t => {
  const f = relayFixture(t), log = path.join(f.dir, 'relay.jsonl'), output = [];
  f.runtime.send = () => ({ messageId: 'logged-native' });
  assert.equal(await runRelay(f.w, 'run-test', { once: true, log, remindInterval: 0, output: row => output.push(row) }), 0);
  assert.equal(output.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), output[0]);
  assert.match(output[0].note, /已由 relay 轉送/);
  assert.equal(await runRelay(f.w, 'run-test', { once: true, log, remindInterval: 0 }), 0);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('relay --once returns failure status for manual-required results', async t => {
  const f = relayFixture(t), output = [];
  f.runtime.send = () => { throw new Error('unconfirmed native call'); };
  assert.equal(await runRelay(f.w, 'run-test', { remindInterval: 0, once: true, output: row => output.push(row) }), 1);
  assert.equal(output[0].state, 'unknown');
});

test('relay polling stops on SIGINT and removes signal listeners', async t => {
  const f = relayFixture(t), count = process.listenerCount('SIGINT');
  f.runtime.send = () => ({ messageId: 'stop-native' });
  const timer = setTimeout(() => process.emit('SIGINT'), 20);
  t.after(() => clearTimeout(timer));
  assert.equal(await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 30, output: () => {} }), 0);
  assert.equal(process.listenerCount('SIGINT'), count);
});

test('a polling relay hands over to a fresh process once the installed code changes', async t => {
  const f = relayFixture(t), output = [], restarts = [];
  f.runtime.send = () => ({ messageId: 'restart-native' });
  let stamp = 'v1';
  const result = await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, output: row => { output.push(row); stamp = 'v2'; },
    stamp: () => stamp, restart: settings => { restarts.push(settings); return 4242; } });
  assert.equal(result, 0);
  assert.equal(restarts.length, 1);
  assert.equal(restarts[0].session, f.w.session);
  assert.deepEqual(output.at(-1).type, 'restarted');
  assert.equal(output.at(-1).pid, 4242);
});

test('the code stamp changes when an installed source file changes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-stamp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'package.json'), '{}'); fs.writeFileSync(path.join(root, 'src', 'a.mjs'), '1');
  const before = codeStamp(root);
  assert.equal(codeStamp(root), before);
  fs.utimesSync(path.join(root, 'src', 'a.mjs'), new Date(), new Date(Date.now() + 60_000));
  assert.notEqual(codeStamp(root), before);
});

test('relay validates poll intervals before touching workflow state', async () => {
  for (const interval of [0, -1, 'NaN', 'Infinity', 2147484]) {
    await assert.rejects(runRelay({}, 'run-test', { once: true, interval }), /interval/);
  }
});

test('relay polling logs failed attempts on subsequent rounds without another native send', async t => {
  const f = relayFixture(t), signal = new AbortController(), output = [];
  let sends = 0;
  f.runtime.send = () => { sends++; throw new Error('unknown delivery'); };
  const result = await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal, output: row => {
    if (row.type) return;
    output.push(row);
    if (output.length === 2) signal.abort();
  } });
  assert.equal(result, 1);
  assert.equal(sends, 1);
  assert.equal(output[1].skipped, true);
  assert.equal(output[1].state, 'unknown');
});

test('relay settles natively ended executors each round so their capacity is freed without manual sync', async t => {
  const f = fixture(t), started = f.launch(), output = [];
  f.root();
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'accepted');
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  assert.equal(await runRelay(f.w, 'run-test', { remindInterval: 0, once: true, output: row => output.push(row) }), 0);
  const settle = output.find(x => x.type === 'settle');
  assert.ok(settle.settled.some(x => x.operationId === started.operation.id && x.previousState === 'accepted' && x.nativeState === 'succeeded'));
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'settled');
  output.length = 0;
  assert.equal(await runRelay(f.w, 'run-test', { remindInterval: 0, once: true, output: row => output.push(row) }), 0);
  assert.equal(output.filter(x => x.type === 'settle').length, 0);
});

test('relay logs a round that fails before any forward and delivers on the next round', async t => {
  const f = relayFixture(t), signal = new AbortController(), output = [];
  const unavailable = () => Object.assign(new Error('spawnSync orca ENOENT'), { code: 'ENOENT' });
  const { relay, settle } = f.w;
  let relayFailures = 1, settleFailures = 1;
  f.w.relay = function (...args) { if (relayFailures-- > 0) throw unavailable(); return relay.apply(this, args); };
  f.w.settle = function (...args) { if (settleFailures-- > 0) throw unavailable(); return settle.apply(this, args); };
  let sends = 0;
  f.runtime.send = () => { sends++; return { messageId: 'after-restart' }; };
  const result = await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal, output: row => {
    output.push(row);
    if (row.state === 'delivered') signal.abort();
  } });
  assert.deepEqual(output.filter(x => x.type === 'round-error').map(x => [x.phase, x.code]), [['settle', 'ENOENT'], ['relay', 'ENOENT']]);
  assert.equal(output.at(-1).state, 'delivered');
  assert.equal(sends, 1);
  assert.equal(result, 1);
});

test('relay keeps polling when a round fails after a forward was refused before any native send', async t => {
  const f = relayFixture(t);
  let forwards = 0, rounds = 0;
  const signal = new AbortController();
  // An admission refusal sends nothing, so retrying it is safe even when its marker could not be stored.
  f.w.forward = () => { forwards++; throw new Error('admission refused'); };
  f.w.mutate = () => { throw Object.assign(new Error('spawnSync orca ENOENT'), { code: 'ENOENT' }); };
  await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal, output: row => { if (row.type === 'round-error' && row.phase === 'relay' && ++rounds === 2) signal.abort(); } });
  assert.equal(forwards, 2);
});

test('relay keeps polling after non-Orca errors and alerts once; it ends for lost ownership and refuses an archived Run', async t => {
  const f = relayFixture(t);
  const alerts = [], errors = [], signal = new AbortController();
  f.w.settle = () => { throw new TypeError('programming error'); };
  f.w.alert = (runId, body) => { alerts.push(body); return { delivered: true }; };
  await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal, output: row => { if (row.type === 'round-error' && errors.push(row) === 3) signal.abort(); } });
  assert.deepEqual(errors.map(x => x.phase), ['settle', 'settle', 'settle']);
  assert.equal(alerts.filter(x => /programming error/.test(x)).length, 1);
  const g = relayFixture(t), identity = g.w.runtime.identity.bind(g.w.runtime), rows = [];
  let calls = 0;
  g.w.runtime.identity = runId => ({ ...identity(runId), owner: ++calls === 1 });
  await runRelay(g.w, 'run-test', { remindInterval: 0, interval: 0.001, output: row => rows.push(row) });
  assert.equal(rows.at(-1).type, 'stopped');
  const h = relayFixture(t);
  h.w.run = runId => ({ ...Workflow.prototype.run.call(h.w, runId), archived: true });
  await assert.rejects(runRelay(h.w, 'run-test', { remindInterval: 0, interval: 0.001, output: () => {} }), /封存/);
});

test('a relay whose conversation Orca no longer places in the Run stops without alerts and leaves the relay record alone', async t => {
  const f = relayFixture(t), identity = f.w.runtime.identity.bind(f.w.runtime), rows = [], alerts = [];
  let calls = 0;
  f.w.runtime.identity = runId => {
    if (++calls > 2) throw Object.assign(new Error('Orca 未確認目前呼叫者屬於此 Run'), { code: 'EDICT_NOT_RUN_CALLER' });
    return identity(runId);
  };
  f.w.alert = (runId, body) => { alerts.push(body); return { delivered: true }; };
  beat('run-test', 30, { session: 'claude:new-coordinator' });
  await runRelay(f.w, 'run-test', { interval: 0.001, output: row => rows.push(row) });
  assert.equal(rows.at(-1).type, 'stopped');
  assert.equal(rows.filter(x => x.type === 'round-error').length, 0);
  assert.deepEqual(alerts, []);
  assert.equal(relayStatus('run-test').session, 'claude:new-coordinator');
});

test('a running relay of another conversation does not block the new coordinator from starting its own', t => {
  fixture(t);
  beat('run-test', 30, { session: 'claude:previous' });
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:previous'), true);
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:next'), false);
  beat('run-test', 30);
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:next'), true, 'a record without a session predates the field and still blocks');
});

test('after a handoff, which keeps the session ID, the previous relay does not block the new coordinator', t => {
  fixture(t);
  beat('run-test', 30, { session: 'claude:root', epoch: null });
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:root', null), true);
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:root', 'handoff-1'), false);
  beat('run-test', 30, { session: 'claude:root', epoch: 'handoff-1' });
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:root', 'handoff-1'), true);
  beat('run-test', 30, { session: 'claude:root' });
  fs.writeFileSync(path.join(process.env.EDICT_HOME, 'relay', 'run-test.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME, 'relay', 'run-test.json'), 'utf8')), epoch: undefined }));
  assert.equal(relayBlocks(relayStatus('run-test'), 'claude:root', 'handoff-1'), true, 'a record without an epoch predates the field and still blocks');
});

test('a relay whose Run another coordinator took over stops without overwriting the relay record', async t => {
  const f = relayFixture(t), rows = [], run = f.w.run.bind(f.w);
  let rounds = 0;
  f.w.run = runId => { const value = run(runId); return ++rounds > 2 ? { ...value, history: [...value.history, { action: 'handoff-accept', id: 'handoff-next' }] } : value; };
  beat('run-test', 30, { session: 'claude:root', epoch: 'handoff-next' });
  await runRelay(f.w, 'run-test', { interval: 0.001, remindInterval: 0, output: row => rows.push(row) });
  assert.equal(rows.at(-1).type, 'stopped');
  assert.equal(relayStatus('run-test').epoch, 'handoff-next');
});

test('a draft held while the agent is working is a queued message, not a stall', t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const sent = [];
  f.runtime.submitDraft = () => { sent.push(1); return { sent: true }; };
  const evidence = { handle: 'term_busy', state: 'ready', stage: 'input_accepted', liveness: 'live', activity: 'working', agentWait: null, terminalStatus: 'running',
    draft: 'You have 1 orchestration message', updatePrompt: false, menu: null };
  f.runtime.stallEvidence = (runId, dispatchId) => dispatchId === started.member.dispatchId ? evidence : { ...evidence, draft: null };
  const row = f.w.stalls('run-test', { unstick: true }).find(x => x.dispatchId === started.member.dispatchId);
  assert.deepEqual(row.findings, []);
  assert.equal(row.unstick, null);
  assert.deepEqual(sent, []);
});

test('stalls sends one CR only for a live draft of this Dispatch with no prompt on screen, once per caller set', t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const sent = [];
  f.runtime.submitDraft = (runId, dispatchId, draft) => { sent.push([dispatchId, draft]); return { sent: true, handle: 'term_held' }; };
  const evidence = { handle: 'term_held', state: 'start_unknown', stage: 'turn_start_unobserved', liveness: 'live', agentWait: null, terminalStatus: 'running',
    draft: 'Write assigned file and submit evidence', updatePrompt: false, menu: null };
  f.runtime.stallEvidence = (runId, dispatchId) => dispatchId === started.member.dispatchId ? evidence : { ...evidence, handle: 'term_idle', draft: null };
  const target = (options) => f.w.stalls('run-test', options).find(x => x.dispatchId === started.member.dispatchId);
  let row = target();
  assert.deepEqual(row.findings, ['draft']);
  assert.equal(row.draftMatches, true);
  assert.equal(row.unstick, null);
  assert.deepEqual(sent, []);
  assert.deepEqual(target({ unstick: true }).unstick, { sent: true, handle: 'term_held' });
  assert.deepEqual(sent, [[started.member.dispatchId, evidence.draft]]);
  // The CR mark lives in the Run, so another caller (a relay --once loop or a restart) does not resend it.
  assert.match(target({ unstick: true }).unstick.reason, /送過一次 CR/);
  const refusals = [
    { draft: 'half typed by a human' },
    { draft: '# Edict my unsent private draft' },
    { draft: 'private ' + evidence.draft },
    { draft: evidence.draft + ' stop' },
    { draft: 'You are working inside Orca.\nTask: ...', updatePrompt: true },
    { draft: 'You have 1 orchestration message. Run `orca orchestration check`.', menu: 'Would you like to run the following command?' },
    { agentWait: { evidence: 'hook' } },
    { liveness: 'unverifiable' },
  ];
  for (const change of refusals) {
    const saved = { ...evidence };
    Object.assign(evidence, change);
    row = target({ unstick: true });
    assert.equal(row.unstick.sent, false, JSON.stringify(change));
    Object.assign(evidence, saved);
  }
  assert.equal(target().draftMatches, true);
  evidence.draft = 'You are working inside Orca. Dispatch preamble';
  assert.equal(target().draftMatches, false);
  evidence.updatePrompt = true;
  assert.deepEqual(target().findings, ['draft', 'update-prompt']);
  assert.equal(sent.length, 1);
  f.as(f.bingbu);
  assert.throws(() => f.w.stalls('run-test'), /owner/);
});

test('relay waits for an unchanged Orca notice across consecutive inactive polls', async t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const draft = 'Run orca orchestration check --terminal term_held';
  const full = 'You have 1 orchestration message. Run orca orchestration check --run run-test --terminal term_held.';
  const lastOutputAt = Date.now();
  const polls = [
    { draft }, { draft: null }, { draft }, { draft, activity: 'working' },
    { draft }, ...Array(3).fill({ draft, lastOutputAt }),
    { draft: full }, { draft: null }, { draft: full }, { draft: full },
    { draft, agentWait: { source: 'hook' } }, { draft: 'unfinished human input' },
  ];
  const signal = new AbortController(), alerts = [], sent = [];
  let round = 0;
  f.runtime.stallEvidence = (_, id) => {
    if (id !== started.member.dispatchId) return { draft: null };
    if (round === polls.length) { signal.abort(); return { draft: null }; }
    return { handle: 'term_held', liveness: 'live', activity: 'idle', lastOutputAt: lastOutputAt - 1000,
      ...polls[round++] };
  };
  f.runtime.submitDraft = () => { sent.push(round); return { sent: true }; };
  await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal,
    output: row => { if (row.type === 'alert' && row.kind === 'stall') alerts.push([round, row.body]); } });
  assert.deepEqual(sent, [12]);
  assert.deepEqual(alerts.map(([n]) => n), [7, 13, 14]);
  assert.match(alerts[1][1], /需要你回應/);
});

test('relay clears a matching draft by default and alerts the root once for a stall it cannot clear', async t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const sent = [];
  f.runtime.submitDraft = (runId, dispatchId) => { sent.push(dispatchId); return { sent: true, handle: 'term_held' }; };
  const evidence = { handle: 'term_held', state: 'ready', stage: 'input_accepted', liveness: 'live', agentWait: null, terminalStatus: 'running',
    draft: 'Write assigned file and submit evidence', updatePrompt: false, menu: null };
  f.runtime.stallEvidence = (runId, dispatchId) => dispatchId === started.member.dispatchId ? evidence : { ...evidence, draft: null };
  const output = [], signal = new AbortController();
  let rounds = 0;
  const workers = f.runtime.workers.bind(f.runtime);
  f.runtime.workers = () => { if (++rounds === 5) signal.abort(); return workers(); };
  await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal, output: row => output.push(row) });
  assert.deepEqual(sent, [started.member.dispatchId]);
  // Round 1 logs the CR, round 2 the refusal to resend; later identical rounds add no rows.
  assert.equal(output.filter(row => row.type === 'stall').length, 2);
  const alerts = output.filter(row => row.type === 'alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'stall');
  assert.equal(alerts[0].delivered, true);
  assert.match(alerts[0].body, /送過一次 CR/);
  // A later --once run neither resends the CR nor repeats the alert.
  await runRelay(f.w, 'run-test', { remindInterval: 0, once: true, output: () => {} });
  assert.deepEqual(sent, [started.member.dispatchId]);
  // The other inbox notice is the launch noticing that no relay had run yet.
  assert.equal(f.runtime.calls.filter(call => call.remind && !/relay 沒有在執行/.test(call.remind)).length, 1);
  assert.ok(f.runtime.calls.filter(call => call.remind).every(call => call.subject === 'relay 警示'));
});

test('stalls reports a live agent idle past the threshold with no in-flight work it launched, and relay alerts once', async t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const now = Date.parse('2026-12-01T10:00:00Z');
  const evidence = { handle: 'term_idle', state: 'ready', stage: 'input_accepted', liveness: 'live', agentWait: null, terminalStatus: 'running',
    draft: null, updatePrompt: false, menu: null, activity: 'idle', lastOutputAt: now - 11 * 60000 };
  f.runtime.stallEvidence = (runId, dispatchId) => dispatchId === started.member.dispatchId ? evidence : { ...evidence, activity: 'working' };
  const target = options => f.w.stalls('run-test', { now, ...options }).find(x => x.dispatchId === started.member.dispatchId);
  assert.deepEqual(target().findings, ['idle']);
  assert.equal(target().idleSince, new Date(now - 11 * 60000).toISOString());
  assert.deepEqual(target({ idleMinutes: 15 }).findings, []);
  for (const change of [{ activity: 'working' }, { liveness: 'unverifiable' }, { lastOutputAt: null }]) {
    const saved = { ...evidence };
    Object.assign(evidence, change);
    assert.deepEqual(target().findings, [], JSON.stringify(change));
    Object.assign(evidence, saved);
  }
  // The owner started the replacement; the supervisor has not seen the result.
  const original = f.w.run.bind(f.w);
  const item = {generation:1,revision:2,result:{contributions:[{operationId:'replacement'}]}};
  const op = {id:'replacement',operationKind:'replacement',actorId:'root',memberId:'child',state:'settled',work:'W-001',generation:1,revision:2,
    result:{at:new Date(now-61000).toISOString()}};
  f.w.run = id => {
    const r=original(id);
    r.items['W-001']=item;
    r.operations[started.operation.id].position='head';
    r.members.child={supervisor:started.member.id};
    r.operations.replacement=op;
    return r;
  };
  assert.equal(target({idleMinutes:15}).replacementResult,'replacement');
  for(const key of ['paused','cancelled','done']) {
    item[key]=true;
    assert.deepEqual(target({idleMinutes:15}).findings,[]);
    item[key]=false;
  }
  op.revision=1;
  assert.deepEqual(target({idleMinutes:15}).findings,[]);
  f.w.run=original;
  // A head waiting on a subordinate it launched is not idle.
  const run = f.w.run.bind(f.w);
  f.w.run = runId => { const snapshot = run(runId); return { ...snapshot, operations: { ...snapshot.operations,
    child: { id: 'child', state: 'accepted', actorId: started.member.id, memberId: 'other', dispatchId: null } } }; };
  assert.deepEqual(target().findings, []);
  f.w.run = run;
  // Relay uses the real clock; the idle episode is alerted once across runs.
  evidence.lastOutputAt = Date.now() - 11 * 60000;
  for (let i = 0; i < 2; i++) await runRelay(f.w, 'run-test', { remindInterval: 0, once: true, output: () => {} });
  const bodies = f.runtime.calls.filter(call => call.remind).map(call => call.remind).filter(body => body.startsWith('派工閒置'));
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /已結束的指令/);
});

test('relay alerts the root once for a forward left for a human and for an unreadable worker terminal', async t => {
  const f = relayFixture(t);
  f.runtime.send = () => { throw Object.assign(new Error('native refusal'), { receipt: { ok: false,
    error: { code: 'runtime_error', message: 'No effects were applied.' } } }); };
  f.runtime.stallEvidence = () => { throw new Error('terminal_handle_stale'); };
  for (let i = 0; i < 2; i++) await runRelay(f.w, 'run-test', { remindInterval: 0, once: true, output: () => {} });
  const bodies = f.runtime.calls.filter(call => call.remind).map(call => call.remind);
  assert.equal(bodies.filter(body => body.startsWith('轉送需要人工處理')).length, 1);
  assert.ok(bodies.some(body => body.startsWith('無法檢查派工狀態')));
  assert.equal(new Set(bodies).size, bodies.length);
});

test('relay settle skips the write transaction when nothing natively ended', async t => {
  const f = fixture(t); f.launch(); f.root();
  const file = path.join(process.env.EDICT_HOME, 'workflow.json'), before = fs.readFileSync(file, 'utf8');
  assert.deepEqual(f.w.settle('run-test', { onlyChanges: true }), []);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('relay logs stall findings to its JSONL and reports each stall query error once', async t => {
  const f = fixture(t), started = f.launch(), log = path.join(f.dir, 'stalls.jsonl'), output = [], signal = new AbortController();
  f.root();
  f.runtime.stallEvidence = (runId, dispatchId) => {
    if (dispatchId === started.member.dispatchId) return { handle: 'term_update', state: 'start_unknown', stage: 'turn_start_unobserved', liveness: 'live', terminalStatus: 'running', draft: null, updatePrompt: true };
    throw new Error('terminal unreadable');
  };
  let rounds = 0;
  const settle = f.w.settle;
  f.w.settle = function (...args) { if (++rounds === 3) signal.abort(); return settle.apply(this, args); };
  await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, log, signal: signal.signal, output: row => output.push(row) });
  const logged = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(logged, output);
  const findings = logged.filter(x => x.type === 'stall' && x.dispatchId === started.member.dispatchId);
  // The same update prompt across two rounds is logged once.
  assert.equal(findings.length, 1);
  assert.deepEqual(findings[0].findings, ['update-prompt']);
  assert.equal(findings[0].unstick, null);
  const errors = logged.filter(x => x.type === 'stall' && x.error);
  assert.ok(errors.length > 0);
  assert.equal(new Set(errors.map(x => x.dispatchId)).size, errors.length);
});

test('workflow reports recoverable corrupt main without changing either file', t => {
  const f = fixture(t), file = path.join(process.env.EDICT_HOME, 'workflow.json');
  const previous = fs.readFileSync(file + '.prev', 'utf8');
  fs.writeFileSync(file, '\0\0\0');
  assert.throws(() => f.w.show('run-test'), error => error.message.includes(file + '.prev') && /手動還原/.test(error.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '\0\0\0');
  assert.equal(fs.readFileSync(file + '.prev', 'utf8'), previous);
});

test('workflow retains the same lock while atomic rename retries', t => {
  const f = fixture(t), file = path.join(process.env.EDICT_HOME, 'workflow.json');
  const lock = path.join(process.env.EDICT_HOME, 'workflow.lock'), rename = fs.renameSync;
  let attempts = 0, held;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) {
      const owner = fs.readFileSync(lock, 'utf8');
      held ??= owner;
      assert.equal(owner, held);
      assert.equal(JSON.parse(owner).pid, process.pid);
      if (++attempts === 1) throw Object.assign(new Error('temporary sharing violation'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  f.root(); f.add('W-RETRY');
  assert.equal(attempts, 2);
  assert.equal(fs.existsSync(lock), false);
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).runs['run-test'].items['W-RETRY']);
});

test('long team send and forward fail before locking or writing any workflow state', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t); f.as(f.zhongshu);
  const file = path.join(process.env.EDICT_HOME, 'workflow.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.runs['run-test'].messages.push({ id: 'forward-long', state: 'owner-required', to: f.menxia.id, from: f.zhongshu.id, work: 'W-001', generation: 1, body: 'x'.repeat(40000) });
  fs.writeFileSync(file, JSON.stringify(db));
  const before = fs.readFileSync(file, 'utf8');
  // An unowned lock would fail after one second if admission reached transaction().
  const lock = path.join(process.env.EDICT_HOME, 'workflow.lock'); fs.writeFileSync(lock, 'unverifiable');
  t.after(() => fs.rmSync(lock, { force: true }));
  assert.throws(() => f.w.message('run-test', f.menxia.id, 'W-001', 'x'.repeat(40000), undefined, 1), /EDICT|過長/);
  f.root(); assert.throws(() => f.w.forward('run-test', 'forward-long'), /過長/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('delegate preflights argv before persisting a member but keeps long stdin specs', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t), file = path.join(process.env.EDICT_HOME, 'workflow.json');
  const session = fs.readdirSync(path.join(process.env.EDICT_HOME, 'sessions')).find(x => x.endsWith('.json'));
  const sessionFile = path.join(process.env.EDICT_HOME, 'sessions', session), data = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
  data.config.roles.bingbu.model = 'x'.repeat(40000);
  fs.writeFileSync(sessionFile, JSON.stringify(data));
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => f.launch(), /過長/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  data.config.roles.bingbu.model = null; fs.writeFileSync(sessionFile, JSON.stringify(data));
  assert.equal(f.launch('W-001', { spec: 'x'.repeat(40000) }).confirmed, true);
});

for (const started of [false, true]) {
  test(`continuation spawn failure with processStarted=${started} has correct state`, t => {
    const f = fixture(t); f.as(f.zhongshu);
    f.runtime.send = () => { throw spawnFailure('orca', ['orchestration', 'send'], {
      error: { code: 'ENAMETOOLONG', message: 'spawnSync orca ENAMETOOLONG' }, pid: started ? 42 : 0, status: null,
    }); };
    assert.throws(() => f.w.message('run-test', f.menxia.id, 'W-001', 'Review', undefined, 1), /ENAMETOOLONG/);
    let run = f.w.run('run-test'); const op = Object.values(run.operations).at(-1);
    assert.equal(op.state, started ? 'unknown' : 'refused');
    assert.equal(run.messages.at(-1).state, op.state);
    assert.equal(run.members[f.menxia.id].retired, undefined);
    if (!started) {
      const file = path.join(process.env.EDICT_HOME, 'workflow.json'), db = JSON.parse(fs.readFileSync(file, 'utf8'));
      db.runs['run-test'].operations[op.id].state = 'unknown';
      db.runs['run-test'].messages.at(-1).state = 'unknown';
      fs.writeFileSync(file, JSON.stringify(db));
    }
    f.runtime.request = () => ({ state: 'absent' });
    assert.equal(f.w.recover('run-test', op.id).state, op.state);
    run = f.w.run('run-test');
    assert.equal(run.members[f.menxia.id].retired, undefined);
  });
}

function refusedSendFixture(t) {
  const f = fixture(t); f.root();
  f.runtime.rows.find(row => row.dispatchId === f.zhongshu.dispatchId).state = 'succeeded';
  f.w.sync('run-test');
  const raw = { ok: false, error: { code: 'runtime_error',
    message: `Dispatch ${f.zhongshu.dispatchId} has no worker Orca started that it can continue; start a new worker with worker-start. No effects were applied. Orchestration mutation request ID: native-probe.`,
    data: { orchestrationRequestId: 'native-probe', originalCommand: ['orca', 'orchestration', 'send'] } } };
  let sends = 0;
  f.runtime.send = () => { sends++; throw Object.assign(new Error(raw.error.message), { receipt: raw }); };
  assert.throws(() => f.w.message('run-test', f.zhongshu.id, undefined, 'Continue planning'), /No effects were applied/);
  const op = Object.values(f.w.run('run-test').operations).at(-1);
  assert.equal(op.state, 'unknown');
  f.runtime.request = () => ({ state: 'absent' });
  const edit = change => {
    const file = path.join(process.env.EDICT_HOME, 'workflow.json'), db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const run = db.runs['run-test'];
    change(run.operations[op.id], run.messages.find(record => record.id === op.id));
    fs.writeFileSync(file, JSON.stringify(db));
  };
  return { ...f, op, raw, edit, sends: () => sends };
}

test('recover combines the native no-effects sentence with an absent request and permits head replacement', t => {
  const f = refusedSendFixture(t);
  assert.throws(() => f.w.replace('run-test', f.zhongshu.id, { spec: 'Continue planning' }), /仍在執行/);
  const recovered = f.w.recover('run-test', f.op.id);
  assert.equal(recovered.state, 'refused');
  assert.equal(recovered.effectsApplied, false);
  const run = f.w.run('run-test'), op = run.operations[f.op.id], message = run.messages.find(x => x.id === op.id);
  assert.equal(op.effectsApplied, false);
  assert.equal(message.state, 'refused');
  assert.equal(message.effectsApplied, false);
  assert.deepEqual(op.rawReceipt, f.raw);
  assert.deepEqual(message.rawReceipt, f.raw);
  assert.equal(run.members[f.zhongshu.id].retired, undefined);
  assert.equal(f.w.recover('run-test', op.id).state, 'refused');
  assert.equal(f.sends(), 1);
  assert.equal(f.w.replace('run-test', f.zhongshu.id, { spec: 'Continue planning' }).confirmed, true);
});

for (const [name, request, edit, expected = 'unknown'] of [
  ['text-only refusal with request found without a receipt', { state: 'pending' }],
  ['completed request with message receipt', { state: 'completed', receipt: { messageId: 'delivered' } }, null, 'message-delivered'],
  ['pending request with accepted checkpoint', { state: 'pending', accepted: { dispatchId: 'accepted-dispatch', taskId: 'accepted-task', runId: 'run-test' } }, null, 'accepted'],
  ['absent request with acceptance receipt', { state: 'absent', receipt: { messageId: 'delivered' } }, null, 'message-delivered'],
  ['absent request with nested acceptance', { state: 'absent', response: { ok: true, result: { messageId: 'delivered' } } }, null, 'message-delivered'],
  ['saved operation receipt', { state: 'absent' }, op => { op.receipt = { messageId: 'delivered' }; }, 'message-delivered'],
  ['saved message receipt', { state: 'absent' }, (_op, message) => { message.receipt = { messageId: 'delivered' }; }],
  ['saved accepted history', { state: 'absent' }, op => { op.receiptHistory = [{ receipt: { accepted: { messageId: 'delivered' } } }]; }],
  ['acceptance inside raw error receipt', { state: 'absent' }, op => { op.rawReceipt.result = { accepted: { messageId: 'delivered' } }; }],
  ['already accepted operation', { state: 'absent' }, op => { op.state = 'accepted'; }, 'accepted'],
  ['ok true wrapper', { state: 'absent' }, op => { op.rawReceipt.ok = true; }],
  ['no no-effects guarantee', { state: 'absent' }, op => { op.rawReceipt.error.message = 'Runtime error'; }],
  ['incomplete no-effects sentence', { state: 'absent' }, op => { op.rawReceipt.error.message = 'No effects were applied'; }],
  ['structured effectsApplied true contradicts text', { state: 'absent' }, op => { op.rawReceipt.error.data.effectsApplied = true; }],
]) {
  test(`recover does not infer refusal from ${name}`, t => {
    const f = refusedSendFixture(t);
    if (edit) f.edit(edit);
    f.runtime.request = () => request;
    f.w.recover('run-test', f.op.id);
    const op = f.w.run('run-test').operations[f.op.id];
    assert.equal(op.state, expected);
    assert.notEqual(op.effectsApplied, false);
    assert.notEqual(f.w.run('run-test').messages.find(x => x.id === op.id).state, 'refused');
    assert.equal(f.sends(), 1);
  });
}

for (const state of ['pending', 'completed']) {
  test(`structured no-effects proof remains refused when request lookup is ${state}`, t => {
    const f = refusedSendFixture(t);
    f.edit(op => {
      op.rawReceipt.error.data.effectsApplied = false;
      op.rawReceipt.error.message = 'Structured refusal';
    });
    f.runtime.request = () => ({ state, receipt: { messageId: 'native-receipt' } });
    const result = f.w.recover('run-test', f.op.id);
    assert.equal(result.state, 'refused');
    assert.equal(result.effectsApplied, false);
    const run = f.w.run('run-test');
    assert.equal(run.operations[f.op.id].state, 'refused');
    assert.equal(run.messages.find(message => message.id === f.op.id).state, 'refused');
    assert.equal(f.sends(), 1);
  });
}

test('recovering a refused forwarded message restores its original owner-required state', t => {
  const f = relayFixture(t);
  f.runtime.send = () => { throw Object.assign(new Error('native refusal'), { receipt: { ok: false,
    error: { code: 'runtime_error', message: 'No effects were applied.' } } }); };
  assert.throws(() => f.w.forward('run-test', f.first.messageId), /native refusal/);
  const forwarded = Object.values(f.w.run('run-test').operations).at(-1);
  f.runtime.request = () => ({ state: 'absent' });
  assert.equal(f.w.recover('run-test', forwarded.id).state, 'refused');
  const messages = f.w.run('run-test').messages;
  assert.equal(messages.find(x => x.id === forwarded.id).effectsApplied, false);
  assert.equal(messages.find(x => x.id === f.first.messageId).state, 'owner-required');
});

// Orca refuses a same-ID retry after restart or handoff (request_mismatch); the forward is left unknown and pending.
function lostForwardFixture(t) {
  const f = relayFixture(t);
  f.runtime.send = () => { throw new Error('response lost'); };
  assert.throws(() => f.w.forward('run-test', f.first.messageId, true), /response lost/);
  const op = Object.values(f.w.run('run-test').operations).at(-1);
  f.runtime.request = () => ({ state: 'pending' });
  const row = (id, extra = {}) => ({ id, to_handle: `dispatch:${f.menxia.dispatchId}`, subject: 'Edict 工作交接', body: f.first.body ?? op.spec, created_at: '2026-11-30T16:42:28Z', delivered_at: '2026-11-30T16:42:29Z', ...extra });
  return { ...f, op, row };
}

test('recover binds a lost forward to its single matching mailbox message', t => {
  const f = lostForwardFixture(t);
  f.runtime.mailbox = [f.row('msg_other', { body: 'different' }), f.row('msg_landed')];
  const result = f.w.recover('run-test', f.op.id);
  assert.equal(result.confirmed, true);
  assert.deepEqual(result.delivery.matches.map(x => x.id), ['msg_landed']);
  const run = f.w.run('run-test');
  assert.equal(run.operations[f.op.id].state, 'message-delivered');
  assert.equal(run.operations[f.op.id].receipt.messageId, 'msg_landed');
});

test('recover keeps a lost forward pending when the mailbox has no match and points to manual resolution', t => {
  const f = lostForwardFixture(t);
  const result = f.w.recover('run-test', f.op.id);
  assert.equal(result.state, 'unknown');
  assert.match(result.next, /--resolve not-delivered/);
  assert.equal(f.w.run('run-test').operations[f.op.id].deliveryCheck.complete, true);
});

test('not-delivered resolution frees the target and lets relay resend under a new request ID', t => {
  const f = lostForwardFixture(t);
  assert.throws(() => f.w.resolve('run-test', f.op.id, { outcome: 'not-delivered' }), /reason/);
  const result = f.w.resolve('run-test', f.op.id, { outcome: 'not-delivered', reason: 'Run mailbox has no message after the request' });
  assert.equal(result.state, 'refused');
  assert.match(result.next, /改回待轉送/);
  let run = f.w.run('run-test');
  const original = run.messages.find(x => x.id === f.first.messageId);
  assert.equal(original.state, 'owner-required');
  assert.equal(original.relayAttempt, undefined);
  assert.equal(original.relayHistory[0].forwardedMessageId, f.op.id);
  assert.equal(run.operations[f.op.id].resolution.reason, 'Run mailbox has no message after the request');
  f.runtime.send = (runId, dispatchId, body, requestId) => { f.runtime.calls.push({ dispatchId, body, requestId }); return { messageId: 'msg_resent' }; };
  const resent = f.w.forward('run-test', f.first.messageId, true);
  assert.equal(resent.state, 'delivered');
  assert.notEqual(f.runtime.calls.at(-1).requestId, f.op.requestId);
});

test('not-delivered resolution requires a complete mailbox without a matching message', t => {
  const f = lostForwardFixture(t);
  f.runtime.mailboxComplete = false;
  assert.throws(() => f.w.resolve('run-test', f.op.id, { outcome: 'not-delivered', reason: 'none seen' }), /不完整/);
  f.runtime.mailboxComplete = true;
  f.runtime.mailbox = [f.row('msg_a'), f.row('msg_b')];
  assert.throws(() => f.w.resolve('run-test', f.op.id, { outcome: 'not-delivered', reason: 'none seen' }), /相符訊息/);
  f.runtime.request = () => ({ state: 'completed' });
  assert.throws(() => f.w.resolve('run-test', f.op.id, { outcome: 'not-delivered', reason: 'none seen' }), /已記錄此請求完成/);
  assert.equal(f.w.run('run-test').operations[f.op.id].state, 'unknown');
});

test('delivered resolution picks one of several matches and rejects other message IDs', t => {
  const f = lostForwardFixture(t);
  f.runtime.mailbox = [f.row('msg_a'), f.row('msg_b')];
  assert.match(f.w.recover('run-test', f.op.id).next, /多則相同訊息/);
  assert.throws(() => f.w.resolve('run-test', f.op.id, { outcome: 'delivered', message: 'msg_unrelated' }), /相符的訊息/);
  const result = f.w.resolve('run-test', f.op.id, { outcome: 'delivered', message: 'msg_b' });
  assert.equal(result.confirmed, true);
  assert.equal(f.w.run('run-test').operations[f.op.id].receipt.messageId, 'msg_b');
  assert.throws(() => f.w.resolve('run-test', f.op.id, { outcome: 'not-delivered', reason: 'late' }), /結果未知/);
});

test('a mailbox message already bound to another operation is not evidence for a lost forward', t => {
  const f = relayFixture(t);
  f.as(f.zhongshu);
  f.runtime.send = () => ({ messageId: 'msg_bound' });
  f.w.message('run-test', f.menxia.id, 'W-001', f.first.body ?? 'Literal body\n中文 $() `text`', undefined, 1);
  f.root();
  f.runtime.send = () => { throw new Error('response lost'); };
  assert.throws(() => f.w.forward('run-test', f.first.messageId, true), /response lost/);
  const op = Object.values(f.w.run('run-test').operations).at(-1);
  f.runtime.request = () => ({ state: 'pending' });
  f.runtime.mailbox = [{ id: 'msg_bound', to_handle: `dispatch:${f.menxia.dispatchId}`, subject: 'Edict 工作交接', body: op.spec }];
  const result = f.w.recover('run-test', op.id);
  assert.equal(result.state, 'unknown');
  assert.equal(result.delivery.matches.length, 0);
});

test('a text-proven refused continuation does not become an executor delivery obligation', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src/result.txt'); fs.writeFileSync(file, 'result');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(row => row.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.send = () => { throw Object.assign(new Error('native refusal'), { receipt: { ok: false,
    error: { code: 'runtime_error', message: 'No effects were applied.' } } }); };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair', undefined, 1), /native refusal/);
  const continuation = Object.values(f.w.run('run-test').operations).at(-1);
  f.runtime.request = () => ({ state: 'absent' });
  const delivered = f.w.run('run-test').items['W-001'].result;
  assert.equal(f.w.recover('run-test', continuation.id).state, 'refused');
  // The refused continuation owes nothing, so the result its admission cleared is back without a resubmission.
  assert.equal(f.w.run('run-test').items['W-001'].result.contributions[0].operationId, started.operation.id);
  assert.equal(delivered, null);
  f.as(started.member);
  const result = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  assert.equal(result.contributions.length, 1);
  f.as(f.xingbu);
  f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: result.digest,
    verdict: 'approved', evidence: [f.proof] });
});

for (const nativeState of ['absent', 'pending']) {
  test(`legacy recovery keeps unknown with incomplete evidence or native ${nativeState}`, { skip: process.platform !== 'win32' }, t => {
    const f = fixture(t); f.as(f.zhongshu);
    f.runtime.send = () => { throw new Error('response lost'); };
    assert.throws(() => f.w.message('run-test', f.menxia.id, 'W-001', 'Review', undefined, 1));
    const file = path.join(process.env.EDICT_HOME, 'workflow.json'), db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const run = db.runs['run-test'], op = Object.values(run.operations).at(-1);
    op.spec = run.messages.at(-1).body = 'x'.repeat(40000);
    if (nativeState === 'pending') op.error = 'orca orchestration send：spawnSync orca ENAMETOOLONG；沒有改用其他 Orca 入口，也沒有重試';
    fs.writeFileSync(file, JSON.stringify(db));
    f.runtime.request = () => ({ state: nativeState });
    assert.equal(f.w.recover('run-test', op.id).state, 'unknown');
  });
}

test('a refused continuation preserves executor contribution and allows a shorter follow-up', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src/result.txt'); fs.writeFileSync(file, 'result');
  f.as(started.member); const result = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.send = () => { throw spawnFailure('orca', ['orchestration', 'send'], { error: { code: 'E2BIG', message: 'E2BIG' }, pid: 0, status: null }); };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair', undefined, 1), /E2BIG/);
  assert.deepEqual(f.w.run('run-test').items['W-001'].result, result);
  f.runtime.send = () => ({ dispatchId: 'dispatch-short', taskId: 'task-short', runId: 'run-test' });
  assert.equal(f.w.message('run-test', started.member.id, 'W-001', 'Read repair.txt', undefined, 1).state, 'delivered');
});

for (const bodySize of [100, 31000, 40000]) {
  test(`legacy recover requires hard-limit proof for ${bodySize} characters`, { skip: process.platform !== 'win32' }, t => {
    const f = fixture(t); f.as(f.zhongshu);
    f.runtime.send = () => { throw new Error('orca orchestration send：spawnSync orca ENAMETOOLONG；沒有改用其他 Orca 入口，也沒有重試'); };
    assert.throws(() => f.w.message('run-test', f.menxia.id, 'W-001', 'Review', undefined, 1));
    const file = path.join(process.env.EDICT_HOME, 'workflow.json'), db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const run = db.runs['run-test'], op = Object.values(run.operations).at(-1);
    op.spec = run.messages.at(-1).body = 'x'.repeat(bodySize);
    fs.writeFileSync(file, JSON.stringify(db));
    f.runtime.request = () => ({ state: 'absent' });
    const result = f.w.recover('run-test', op.id);
    assert.equal(result.state, bodySize === 40000 ? 'refused' : 'unknown');
    assert.equal(f.w.run('run-test').messages.at(-1).state, result.state);
    assert.equal(f.w.run('run-test').members[f.menxia.id].retired, undefined);
  });
}

for (const status of ['ended', 'running', 'unknown', 'unavailable']) {
  test(`admission accounts for other Run members with ${status} evidence`, t => {
    const f = fixture(t), file = path.join(process.env.EDICT_HOME, 'workflow.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const old = structuredClone(db.runs['run-test']); old.id = 'old-run';
    old.operations = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [i, {
      id: `old-${i}`, memberId: `old-member-${i}`, runId: old.id, state: 'accepted', position: 'head',
    }]));
    db.runs[old.id] = old;
    fs.writeFileSync(file, JSON.stringify(db));
    f.runtime.capacityEvidence = (id) => {
      assert.equal(id, old.id);
      if (status === 'unavailable') throw new Error('native unavailable');
      return { ended: status === 'ended' };
    };
    if (status === 'ended') assert.equal(f.launch().confirmed, true);
    else assert.throws(() => f.launch(), /派工資源已滿/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).runs[old.id], old);
  });
}

function addOtherRun(f, count = 16) {
  const file = path.join(process.env.EDICT_HOME, 'workflow.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.runs.other = { ...structuredClone(db.runs['run-test']), id: 'other', operations: Object.fromEntries(Array.from({ length: count }, (_, i) => [i, {
    id: `other-${i}`, memberId: `other-${i}`, dispatchId: `dispatch-other-${i}`, taskId: `task-other-${i}`, runId: 'other', position: 'head', state: 'accepted',
  }])) };
  fs.writeFileSync(file, JSON.stringify(db));
  return file;
}

for (const action of ['launch', 'replace', 'message']) {
  test(`${action} queries capacity only outside workflow.lock and reuses ended cache`, t => {
    const f = fixture(t);
    if (action === 'replace') {
      f.runtime.rows.forEach(row => { row.state = 'succeeded'; });
      f.w.sync('run-test');
      f.root();
    } else if (action === 'message') f.as(f.zhongshu);
    addOtherRun(f);
    let queries = 0, queriedWhileLocked = false;
    f.runtime.capacityEvidence = () => {
      queries++;
      queriedWhileLocked ||= fs.existsSync(path.join(process.env.EDICT_HOME, 'workflow.lock'));
      return { ended: true, reason: 'terminal-missing' };
    };
    if (action === 'launch') {
      f.launch('W-001', { reads: ['src/a'], writes: ['src/a'] });
      f.launch('W-001', { reads: ['src/b'], writes: ['src/b'] });
    } else if (action === 'replace') {
      f.w.replace('run-test', f.zhongshu.id, { spec: 'Continue planning' });
      f.w.launch('run-test', 'zhongshu', 'head', undefined, { spec: 'Reuse existing member' });
    } else {
      f.w.message('run-test', f.menxia.id, 'W-001', 'Review the plan', undefined, 1);
      f.w.message('run-test', f.menxia.id, 'W-001', 'Review the plan again', undefined, 1);
    }
    assert.equal(queriedWhileLocked, false);
    assert.equal(queries, 16);
    assert.equal(fs.readdirSync(path.join(process.env.EDICT_HOME, 'capacity-ended')).length, 16);
  });
}

test('operations appearing after the capacity snapshot remain counted during admission', t => {
  const f = fixture(t), file = addOtherRun(f, 1);
  let queries = 0;
  f.runtime.capacityEvidence = () => {
    queries++;
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (let i = 1; i <= 16; i++) db.runs.other.operations[i] = {
      id: `new-${i}`, memberId: `new-${i}`, dispatchId: `new-dispatch-${i}`, taskId: `new-task-${i}`, runId: 'other', position: 'head', state: 'accepted',
    };
    fs.writeFileSync(file, JSON.stringify(db));
    return { ended: true, reason: 'terminal-missing' };
  };
  assert.throws(() => f.launch(), /派工資源已滿/);
  assert.equal(queries, 1);
});

test('current Run executor limit is unchanged even if native capacity evidence says ended', t => {
  const f = fixture(t); setExecutorLimit(3);
  f.runtime.capacityEvidence = () => { throw new Error('current Run must not be queried'); };
  for (const name of ['one', 'two', 'three']) f.launch('W-001', { reads: [`src/${name}`], writes: [`src/${name}`] });
  assert.match(f.launch('W-001', { reads: ['src/four'], writes: ['src/four'] }).reason, /派工資源已滿/);
});

test('delegation names and status expose all subordinate assignments and cross-worktree locations', t => {
  const f = fixture(t);
  const first = f.launch('W-001', { title: '冰霜特效', reads: ['src/frost'], writes: ['src/frost'], worktree: `path:${f.project}` });
  const second = f.launch('W-001', { title: '傷害數值', reads: ['src/damage'], writes: ['src/damage'] });
  assert.match(first.presentation.label, /兵部郎中.*W-001 冰霜特效.*←兵部尚書/);
  assert.notEqual(first.presentation.label, second.presentation.label);
  assert.match(f.runtime.calls.at(-1).options.title, /兵部郎中.*傷害數值/);
  const tree = workflowStatus('codex:workflow')[0].hierarchy[0];
  const shangshu = tree.children.find(x => x.role === 'shangshu');
  const bingbu = shangshu.children.find(x => x.role === 'bingbu');
  assert.equal(bingbu.memberId, f.bingbu.id);
  assert.deepEqual(bingbu.children.map(x => x.assignment), ['冰霜特效', '傷害數值']);
  assert.equal(bingbu.children[0].supervisorId, f.bingbu.id);
  assert.equal(bingbu.children[0].worktree, f.project);
  assert.equal(bingbu.children[0].workerState, null);
  f.root(); f.w.sync('run-test');
  const synced = f.w.show('run-test').hierarchy[0].children.find(x => x.role === 'shangshu').children.find(x => x.role === 'bingbu').children[0];
  assert.equal(synced.workerState, 'ready');
  assert.ok(synced.observedAt);
});

test('presentation failure preserves accepted work and sync retries only presentation', t => {
  const f = fixture(t); f.runtime.rename = () => { throw new Error('UI unavailable'); };
  const started = f.launch('W-001', { title: '冰霜特效' });
  assert.equal(started.confirmed, true);
  assert.equal(started.operation.state, 'accepted');
  assert.equal(started.presentation.state, 'unconfirmed');
  const starts = f.runtime.counter;
  let renamed = 0;
  f.runtime.rename = () => { renamed++; return { state: 'applied' }; };
  f.root(); f.w.sync('run-test');
  assert.equal(f.runtime.counter, starts);
  assert.equal(f.w.run('run-test').members[started.member.id].presentation.state, 'applied');
  const attempts = renamed; f.w.sync('run-test');
  assert.equal(renamed, attempts);
});

test('verified head continuation keeps the same member, scope and approval without resending', t => {
  const f = fixture(t), old = f.shangshu.dispatchId;
  f.as(f.zhongshu);
  const before = f.w.run('run-test');
  let sends = 0;
  f.runtime.dispatch = id => ({ id, taskId: 'next-task', runId: 'run-test', followUpOf: old });
  f.runtime.send = () => ({ messageId: 'm' + ++sends, message: { run_id: 'run-test', to_handle: 'dispatch:next' } });
  const sent = f.w.message('run-test', f.shangshu.id, 'W-001', 'Continue the approved work', undefined, 1);
  const run = f.w.run('run-test'), member = run.members[f.shangshu.id];
  assert.equal(member.dispatchId, 'next');
  assert.deepEqual(member.scopes, before.members[member.id].scopes);
  assert.deepEqual(run.decisions, before.decisions);
  assert.equal(run.operations[sent.id].state, 'accepted');
  assert.equal(run.operations[sent.id].taskId, 'next-task');
  f.as(f.shangshu);
  assert.throws(() => f.w.show('run-test', 'W-001'), /有效團隊成員/);
  f.as(member);
  f.w.show('run-test', 'W-001');
  assert.equal(sends, 1);
});

test('an authenticated head can resume when Orca opens the follow-up after delivery', t => {
  const f = fixture(t), old = f.shangshu.dispatchId;
  f.as(f.zhongshu);
  f.runtime.send = () => ({ messageId: 'late', message: { run_id: 'run-test', to_handle: 'dispatch:' + old } });
  const sent = f.w.message('run-test', f.shangshu.id, 'W-001', 'Continue the approved work', undefined, 1);
  f.runtime.actor = { owner: false, dispatchId: 'late', taskId: 'late-task', followUpOf: old };
  f.w.show('run-test', 'W-001');
  f.w.settle('run-test');
  const r = f.w.run('run-test');
  assert.equal(r.members[f.shangshu.id].dispatchId, 'late');
  assert.equal(r.operations[sent.id].dispatchId, 'late');
  assert.equal(r.operations[sent.id].state, 'accepted');
  f.runtime.actor = { owner: false, dispatchId: 'stale', taskId: 'task', followUpOf: old };
  assert.throws(() => f.w.show('run-test', 'W-001'), /有效團隊成員/);
});

test('a head cannot take a foreign, revoked or unrelated delivery, and can retry a missed lookup', t => {
  const f = fixture(t), old = f.shangshu.dispatchId;
  f.as(f.zhongshu);
  for (const [id, override] of [['other', { followUpOf: 'unrelated' }], ['remote', { runId: 'foreign' }],
      ['revoked', { capabilityRevokedAt: 'revoked' }], ['missing', null]]) {
    f.runtime.dispatch = target => {
      if (!override) throw Error('worker-show unavailable');
      return { id: target, runId: 'run-test', taskId: 'task', followUpOf: old, ...override };
    };
    f.runtime.send = () => ({ messageId: 'm-' + id, message: { run_id: 'run-test', to_handle: 'dispatch:' + id } });
    const sent = f.w.message('run-test', f.shangshu.id, 'W-001', 'Report ' + id, undefined, 1);
    assert.match(sent.next, /勿重送/);
    assert.equal(f.w.run('run-test').members[f.shangshu.id].dispatchId, old);
  }
  f.runtime.actor = { owner: false, dispatchId: 'missing', followUpOf: old, taskId: 'retry' };
  f.w.settle('run-test');
  assert.equal(f.w.run('run-test').members[f.shangshu.id].dispatchId, 'missing');
});

test('head handoff keeps the assignment visible on its existing Dispatch', t => {
  const f = fixture(t); f.as(f.zhongshu);
  f.w.message('run-test', f.shangshu.id, 'W-001', 'Dispatch the approved work', undefined, 1);
  const head = workflowStatus('codex:workflow')[0].hierarchy[0].children.find(x => x.role === 'shangshu');
  assert.equal(head.work, 'W-001');
  assert.equal(head.assignment, 'W-001');
});

test('a design-only item closes on its approved plan without an implementation result', t => {
  const f = fixture(t);
  f.root(); f.w.add('run-test', { id: 'W-002', title: 'Design only', requirement: 'Write a design table', reads: ['src'], writes: [], resources: [], acceptance: ['Design reviewed'] });
  f.as(f.zhongshu);
  const proposal = f.w.plan('run-test', 'W-002', { generation: 1, description: 'Design table for three skills', reads: ['src'], writes: [], acceptance: ['Design reviewed'] });
  f.w.launch('run-test', 'menxia', 'head', 'W-002', { spec: 'Review W-002', generation: 1 });
  f.as(f.menxia);
  assert.throws(() => f.w.review('run-test', 'W-002', { generation: 1, kind: 'closure-confirmation', digest: proposal.digest, verdict: 'approved', evidence: [f.proof] }), /設計型工作缺少已核可的方案/);
  f.w.review('run-test', 'W-002', { generation: 1, kind: 'plan-approval', digest: proposal.digest, verdict: 'approved', evidence: [f.proof] });
  assert.throws(() => f.w.review('run-test', 'W-002', { generation: 1, kind: 'closure-confirmation', digest: 'wrong', verdict: 'approved', evidence: [f.proof] }), /摘要不符/);
  f.root();
  const receipt = f.w.receive('run-test', 'W-002 的方案有涵蓋三種技能嗎？');
  f.as(f.menxia);
  assert.throws(() => f.w.review('run-test', 'W-002', { generation: 1, kind: 'closure-confirmation', digest: proposal.digest, verdict: 'approved', evidence: [f.proof] }), /核對後續交辦/);
  f.root();
  const pending = f.w.requests('run-test', receipt.id).rows[0];
  assert.ok(pending.check.includes('W-002'));
  f.w.routeRequest('run-test', receipt.id, ['W-002'], '已說明涵蓋三種技能，原範圍不變', true, [], pending.check);
  f.as(f.menxia);
  f.w.review('run-test', 'W-002', { generation: 1, kind: 'closure-confirmation', digest: proposal.digest, verdict: 'approved', evidence: [f.proof] });
  assert.equal(f.w.run('run-test').items['W-002'].done, true);
  // An item that authorizes writes still needs a delivered result.
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: f.proposal.digest, verdict: 'approved', evidence: [f.proof] }), /缺少有效方案、完整交付或成果/);
});

test('native-bound head hierarchy completes plan, independent acceptance and Menxia closure', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src/result.txt'); fs.writeFileSync(file, 'delivered');
  f.as(started.member);
  const result = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  assert.equal(f.w.run('run-test').items['W-001'].done, false);
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: result.digest, verdict: 'approved', evidence: [f.proof] }), /職權/);
  f.as(f.xingbu);
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: result.digest, verdict: 'approved', evidence: [f.proof] }), /仍有可能/);
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  f.as(f.xingbu); f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: result.digest, verdict: 'approved', evidence: [f.proof] });
  f.as(f.shangshu);
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'approved', evidence: [f.proof] }), /職權/);
  const step = () => f.w.taijian('run-test').attention.find(x => x.key === 'review:W-001').text;
  f.root(); assert.match(step(), /尚書確認本版整合/);
  f.as(f.shangshu); f.w.message('run-test', f.menxia.id, 'W-001', 'Integrated', undefined, 1, 'handoff', false, false, false, undefined, result.digest);
  f.root(); assert.match(step(), /等待門下結案確認$/);
  const check=path.join(f.dir,'test.log');
  fs.writeFileSync(check,'PASS');
  f.as(f.xingbu);
  f.w.review('run-test','W-001',{generation:1,kind:'artifact-acceptance',digest:result.digest,verdict:'approved',evidence:[check]});
  for (const value of ['FAIL',null]) {
    if (value) fs.writeFileSync(check,value); else fs.unlinkSync(check);
    f.as(f.menxia);
    assert.throws(()=>f.w.review('run-test','W-001',{generation:1,kind:'closure-confirmation',digest:result.digest,verdict:'approved',evidence:[f.proof]}),/獨立驗收/);
    f.root(); assert.match(step(),/刑部驗收/);
  }
  fs.writeFileSync(check,'PASS');
  f.as(f.shangshu); f.w.message('run-test', f.menxia.id, 'W-001', 'Integrated', undefined, 1, 'handoff', false, false, false, undefined, result.digest);
  // A rejected closure names 尚書 as the next actor instead of leaving the item waiting on 門下.
  f.as(f.menxia); f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'rejected', evidence: [f.proof], reason: 'missing integration note' });
  f.root(); assert.match(step(), /等待尚書依門下退回意見修正/);
  f.as(f.menxia); f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'approved', evidence: [f.proof] });
  assert.equal(f.w.show('run-test').items[0].status, 'Done');
  const notification = f.w.message('run-test', f.shangshu.id, 'W-001', 'Closure confirmed', undefined, 1, 'report');
  assert.equal(notification.state, 'delivered');
  assert.throws(() => f.w.message('run-test', f.shangshu.id, 'W-001', 'Start more work', undefined, 1), /結案/);
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Run more code', undefined, 1, 'report'), /只能送既有頭領/);
});

test('an item with one part delivered and another still being written stays WIP, not awaiting 刑部', t => {
  const f = fixture(t);
  const first = f.launch(undefined, { writes: ['src/a.txt'] }), second = f.launch(undefined, { writes: ['src/b.txt'] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'part one');
  f.as(first.member); f.w.result('run-test', first.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === first.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  assert.equal(f.w.show('run-test').items[0].status, 'WIP');
  assert.equal(f.w.taijian('run-test').attention.some(x => x.key === 'review:W-001'), false);
  f.as(second.member); const other = path.join(f.project, 'src/b.txt'); fs.writeFileSync(other, 'part two');
  f.w.result('run-test', second.operation.id, { files: [other] });
  f.runtime.rows.find(x => x.dispatchId === second.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  assert.equal(f.w.show('run-test').items[0].status, 'Review');
  assert.match(f.w.taijian('run-test').attention.find(x => x.key === 'review:W-001').text, /等待刑部驗收成果/);
});

test('a plan whose acceptance is left to 門下 closes without 刑部; switching it needs a new approval', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  assert.throws(() => f.w.plan('run-test', 'W-001', { generation: 1, description: 'Write src/result.txt', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'], acceptanceBy: 'nobody' }), /acceptanceBy 必須為 xingbu/);
  const plan = f.w.plan('run-test', 'W-001', { generation: 1, description: 'Write src/result.txt', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'], acceptanceBy: 'menxia' });
  assert.equal(plan.revision, f.proposal.revision + 1);
  f.as(f.menxia); f.approve(plan.digest);
  f.as(f.bingbu); const started = f.launch();
  const file = path.join(f.project, 'src/result.txt'); fs.writeFileSync(file, 'delivered');
  f.as(started.member); const result = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  assert.match(f.w.taijian('run-test').attention.find(x => x.key === 'review:W-001').text, /等待門下結案確認$/);
  f.as(f.menxia); f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'approved', evidence: [f.proof] });
  assert.equal(f.w.show('run-test').items[0].status, 'Done');
});

test('Git follow-up separates closure, question, dispatch and verified commit', t => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', ['-C', f.project, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  f.as(f.zhongshu);
  const plan = f.w.plan('run-test', 'W-001', { generation: 1, description: 'Write src/result.txt', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'], acceptanceBy: 'menxia' });
  f.as(f.menxia); f.approve(plan.digest);
  f.as(f.bingbu); const started = f.launch();
  const file = path.join(f.project, 'src/result.txt'), draft = path.join(f.project, 'src/draft.md');
  const ignored = path.join(f.project, 'src/畫面.png');
  fs.writeFileSync(path.join(f.project, '.gitignore'), '*.png\n');
  fs.writeFileSync(ignored, 'local preview');
  fs.writeFileSync(file, 'deliver'); fs.writeFileSync(draft, 'declined');
  fs.writeFileSync(path.join(f.project, 'unrelated.txt'), 'leave alone');
  f.as(started.member);
  const result = f.w.result('run-test', started.operation.id, { files: [file, draft, ignored] }).result;
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.menxia);
  const exception = { file: draft, kind: 'rejected-research', reason: 'User declined the proposal' };
  const close = gitExclusions => f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'approved', evidence: [f.proof], gitExclusions });
  git('add', '--', 'src/result.txt');
  assert.throws(() => close([exception, { ...exception, file }]), /Git 例外/);
  const decision = close([exception]);
  assert.deepEqual(decision.git.links, [{ question: 1 }]);
  assert.equal(f.w.show('run-test').items[0].status, 'Done');
  f.root();
  const q = f.w.run('run-test').userQuestion;
  assert.deepEqual(q.gitJob.files.map(x => x.file), [file]);
  assert.throws(()=>f.w.reviewFeedback('run-test', null, {number:1,revision:q.at,changes:[{index:0,action:'甲',text:'先不要'}]}), /Git 決定/);
  assert.throws(() => f.w.remindAnswer('run-test', 'A1: 好'), /明確選擇/);
  assert.throws(() => f.w.remindAnswer('run-test', 'A1: 甲\n但先不要提交'), /明確選擇/);
  f.w.remindAnswer('run-test', 'A1: 乙');
  assert.equal(f.w.show('run-test').items.length, 1);
  assert.equal(f.w.show('run-test').items[0].gitStatus, '僅留本機');
  f.w.remindReopen('run-test');
  f.w.remindAnswer('run-test', 'A1: 甲');
  const job = f.w.run('run-test').items['W-002'];
  assert.equal(job.gitJob.source, 'W-001');
  f.w.relay('run-test'); f.w.relay('run-test');
  assert.equal(f.w.run('run-test').messages.filter(m => m.work === job.id).length, 1);
  assert.throws(() => f.w.remindReopen('run-test'), /已交接/);
  f.as(f.zhongshu);
  const p = f.w.plan('run-test', job.id, { generation: 1, description: 'Commit', resources: job.resources });
  f.as(f.menxia); f.approve(p.digest, job.id);
  const spec = { generation: 1, spec: 'Commit approved output', resources: job.resources };
  f.as(f.shangshu);
  assert.throws(() => f.launch(job.id, spec), /限工部/);
  const worker = f.w.launch('run-test', 'gongbu', 'executor', job.id, spec);
  f.as(worker.member);
  const report = path.join(process.env.EDICT_HOME, 'artifacts', worker.operation.id, 'commit.txt');
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(report, 'fixture');
  const submit = commit => f.w.result('run-test', worker.operation.id, { files: [report], commit });
  assert.throws(() => submit('bad'), /完整 commit/);
  const head = git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit-tree', git('write-tree'), '-m', 'fixture');
  git('update-ref', 'HEAD', head);
  git('add', '--', '.gitignore');
  const extra = git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit-tree', git('write-tree'), '-p', head, '-m', 'other work');
  git('update-ref', 'HEAD', extra);
  assert.throws(() => submit(extra), /檔案與核准清單不符/);
  const receipt = submit(head);
  f.runtime.rows.find(x => x.dispatchId === worker.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.menxia);
  f.w.review('run-test', job.id, { generation: 1, kind: 'closure-confirmation', digest: receipt.result.digest, verdict: 'approved', evidence: [f.proof] });
  const view = f.w.show('run-test');
  assert.equal(view.items.length, 2);
  assert.equal(view.items[1].commit, head);
  assert.ok(view.items[0].gitStatus.includes(head.slice(0, 10)));
  assert.ok(renderBoard(workflowBoard(f.w.session, 'run-test')).includes(head.slice(0, 10)));
  assert.match(git('status', '--short'), /\?\? unrelated.txt/);
});

test('Git follow-up schedules authorized paths without asking and refuses stale content', t => {
  const f = fixture(t);
  execFileSync('git', ['-C', f.project, 'init', '-q']);
  f.root(); f.add('W-002', { commitFiles: ['src/file.txt'] });
  f.as(f.zhongshu);
  const plan = f.w.plan('run-test', 'W-002', { generation: 1, description: 'Write file', writes: ['src'], acceptanceBy: 'menxia' });
  f.as(f.menxia); f.approve(plan.digest, 'W-002');
  f.as(f.shangshu); const started = f.launch('W-002');
  const file = path.join(f.project, 'src/file.txt');
  fs.writeFileSync(file, 'one'); f.as(started.member);
  const result = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.menxia);
  const saved = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = file;
  try {
    const decision = f.w.review('run-test', 'W-002', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'approved', evidence: [f.proof] });
    assert.equal(decision.git.pending, true);
    assert.equal(f.w.run('run-test').items['W-002'].done, true);
  } finally {
    if (saved === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = saved;
  }
  f.root(); f.w.relay('run-test');
  assert.deepEqual(f.w.run('run-test').items['W-002'].gitLinks, [{ work: 'W-003' }]);
  const run = f.w.run('run-test'), job = run.items['W-003'];
  assert.ok(!run.userQuestion);
  f.as(f.zhongshu);
  const p = f.w.plan('run-test', job.id, { generation: 1, description: 'Commit', resources: job.resources });
  f.as(f.menxia); f.approve(p.digest, job.id);
  fs.writeFileSync(file, 'two'); f.as(f.shangshu);
  assert.throws(() => f.w.launch('run-test', 'gongbu', 'executor', job.id, { generation: 1, spec: 'Commit', resources: job.resources }), /版本已變更/);
});

test('a plan without acceptanceBy still needs 刑部 before closure', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src/result.txt'); fs.writeFileSync(file, 'delivered');
  f.as(started.member); const result = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  assert.equal(f.w.run('run-test').items['W-001'].plan.acceptanceBy, 'xingbu');
  f.as(f.menxia);
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: result.digest, verdict: 'approved', evidence: [f.proof] }), /獨立驗收或在途工作尚未收斂/);
});

test('unknown native caller, executor delegation and cross-department heads are rejected without mutations', t => {
  const f = fixture(t); const calls = f.runtime.calls.length;
  f.runtime.actor = { owner: false, dispatchId: 'forged' };
  assert.throws(() => f.launch(), /原生呼叫者/);
  f.as(f.xingbu); assert.throws(() => f.launch(), /自己省部/);
  f.as(f.bingbu); const started = f.launch(); f.as(started.member);
  assert.throws(() => f.launch(), /沒有派工權/);
  assert.equal(f.runtime.calls.length, calls + 1);
});

test('scope widening and stale or rejected approval cannot launch work', t => {
  const f = fixture(t), calls = f.runtime.calls.length;
  assert.throws(() => f.launch('W-001', { writes: ['other'] }), /超出/);
  f.as(f.menxia); f.approve(f.proposal.digest, 'W-001', 'rejected');
  f.as(f.bingbu); assert.throws(() => f.launch(), /核可/);
  f.as(f.zhongshu);
  assert.equal(f.plan().digest, f.proposal.digest);
  const next = f.w.plan('run-test', 'W-001', { generation: 1, description: 'Write src/result.txt and its test', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'] });
  f.as(f.menxia); assert.throws(() => f.approve(f.proposal.digest), /版本/);
  f.approve(next.digest); f.as(f.bingbu); f.launch();
  assert.equal(f.runtime.calls.length, calls + 1);
});

test('pause before admission rejects start; resume cannot bypass enclosing Run pause', t => {
  const f = fixture(t), calls = f.runtime.calls.length;
  f.root(); f.w.control('run-test', 'pause', 'W-001');
  f.as(f.bingbu); assert.throws(() => f.launch(), /暫停/);
  f.root(); f.w.control('run-test', 'pause'); f.w.control('run-test', 'resume', 'W-001');
  f.as(f.bingbu); assert.throws(() => f.launch(), /暫停/);
  assert.equal(f.runtime.calls.length, calls);
});

test('pause after durable submission preserves native receipt and reports in-flight work', t => {
  const f = fixture(t);
  f.runtime.onStart = () => { const prior = f.runtime.actor; f.root(); f.w.control('run-test', 'pause', 'W-001'); f.runtime.actor = prior; };
  const started = f.launch();
  assert.equal(started.confirmed, true);
  assert.equal(f.w.run('run-test').items['W-001'].paused, true);
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'accepted');
});

test('cancel persists across late results and cannot be cleared by resume', t => {
  const f = fixture(t), started = f.launch(); f.root();
  f.w.control('run-test', 'cancel', 'W-001');
  assert.equal(f.w.show('run-test').items.find(x => x.id === 'W-001').status, 'Cancelled', 'a cancelled item is closed, not Blocked');
  assert.throws(() => f.w.control('run-test', 'resume', 'W-001'), /取消世代/);
  const file = path.join(f.project, 'src/result.txt'); fs.writeFileSync(file, 'late result');
  f.as(started.member); const archived = f.w.result('run-test', started.operation.id, { files: [file] });
  assert.equal(archived.archivedOnly, true);
  assert.equal(f.w.run('run-test').items['W-001'].result, null);
  f.as(f.bingbu); assert.throws(() => f.launch(), /取消/);
  f.root(); f.w.sync('run-test'); f.w.control('run-test', 'restart', 'W-001');
  assert.equal(f.w.run('run-test').items['W-001'].generation, 2);
  assert.equal(f.w.run('run-test').items['W-001'].plan, null);
});

test('off between submission and receipt preserves receipt but prohibits subsequent work', t => {
  const f = fixture(t);
  f.runtime.onStart = () => { const prior=f.runtime.actor; f.root(); setWorkflowEnabled('codex:workflow', false, f.runtime); deactivate('codex:workflow'); f.runtime.actor=prior; };
  const started = f.launch();
  assert.equal(started.confirmed, true);
  assert.ok(f.w.run('run-test').operations[started.operation.id].receipt.dispatchId);
  assert.throws(() => f.launch(), /尚未啟用/);
});

test('same-file claims conflict; distinct readonly verification waits for writers', t => {
  const f = fixture(t); f.launch(); const calls = f.runtime.calls.length;
  assert.throws(() => f.launch(), /範圍衝突/);
  f.as(f.xingbu);
  assert.throws(() => f.w.launch('run-test', 'xingbu', 'executor', 'W-001', { spec: 'Read assigned source', generation: 1, phase: 'verification' }), /範圍衝突/);
  assert.equal(f.runtime.calls.length, calls);
});

test('overlap rejection names the in-flight work, operation and conflicting dimension', t => {
  const f = fixture(t), first = f.launch('W-001', { reads: ['src'], writes: ['src/a.txt'] });
  const error = (() => { try { f.launch('W-001', { reads: ['src/a.txt'], writes: ['src/a.txt'] }); } catch (e) { return e; } })();
  assert.match(error.message, /^與在途工作的檔案或工具範圍衝突：/);
  assert.match(error.message, new RegExp(`W-001 bingbu/executor 操作 ${first.operation.id}`));
  assert.match(error.message, /寫入\/寫入：本次寫入 src\/a\.txt，在途寫入 src\/a\.txt/);
  // Implementation reads are lookups; only verification reads are named as a conflicting dimension.
  assert.doesNotMatch(error.message, /讀取\/寫入|寫入\/讀取/);
  assert.doesNotMatch(error.message, /routes|tail|\d+:\d+/);
  assert.doesNotMatch(error.message, /保守視為重疊/);
});

test('sibling outputs under a wholly read directory run in parallel', t => {
  const f = fixture(t); f.launch('W-001', { reads: ['src'], writes: ['src/a.txt'] });
  assert.equal(f.launch('W-001', { reads: ['src'], writes: ['src/b.txt'] }).confirmed, true);
});

test('verification reading a directory waits for a writer inside it, with a hint', t => {
  const f = fixture(t); f.launch('W-001', { reads: [], writes: ['src/a.txt'] });
  f.as(f.xingbu);
  assert.throws(() => f.w.launch('run-test', 'xingbu', 'executor', 'W-001', { spec: 'Test src', generation: 1, phase: 'verification', reads: ['src'] }), /讀取\/寫入：本次讀取 src，在途寫入 src\/a\.txt.*讀取目錄 src 涵蓋另一方在該目錄內的寫入/);
});

test('a writer waits for an in-flight verification that reads its target', t => {
  const f = fixture(t);
  f.as(f.xingbu); f.w.launch('run-test', 'xingbu', 'executor', 'W-001', { spec: 'Test src', generation: 1, phase: 'verification', reads: ['src'] });
  f.as(f.bingbu);
  assert.throws(() => f.launch('W-001', { reads: [], writes: ['src/a.txt'] }), /寫入\/讀取：本次寫入 src\/a\.txt，在途讀取 src/);
});

test('omitted delegation resources claim nothing instead of inheriting the plan', t => {
  const f = fixture(t);
  withPlanResources(f, ['vite-5216']);
  const first = f.launch('W-001', { reads: [], writes: ['src/a.txt'] });
  assert.deepEqual(first.operation.resources, []);
  f.launch('W-001', { reads: [], writes: ['src/b.txt'], resources: ['vite-5216'] });
  assert.throws(() => f.launch('W-001', { reads: [], writes: ['src/c.txt'], resources: ['vite-5216'] }), /共用工具資源 vite-5216/);
});

test('sibling outputs with file-level reads run in parallel', t => {
  const f = fixture(t); f.launch('W-001', { reads: ['src/input.txt'], writes: ['src/a.txt'] });
  assert.equal(f.launch('W-001', { reads: ['src/input.txt'], writes: ['src/b.txt'] }).confirmed, true);
});

test('shared tool resources are named; distinct resources and disjoint paths run in parallel', t => {
  const f = fixture(t);
  f.root(); f.w.add('run-test', { id: 'W-002', title: 'VFX', requirement: 'Implement VFX', reads: ['src/vfx'], writes: ['src/vfx'], resources: ['vite-5216'], acceptance: ['Check'] });
  f.w.add('run-test', { id: 'W-003', title: 'Growth', requirement: 'Implement growth', reads: ['src/growth'], writes: ['src/growth'], resources: ['vite-5216', 'vite-5217'], acceptance: ['Check'] });
  f.as(f.zhongshu);
  for (const [id, resources] of [['W-002', ['vite-5216']], ['W-003', ['vite-5216', 'vite-5217']]]) {
    const proposal = f.w.plan('run-test', id, { generation: 1, description: id, reads: [`src/${id === 'W-002' ? 'vfx' : 'growth'}`], writes: [`src/${id === 'W-002' ? 'vfx' : 'growth'}`], resources });
    f.w.launch('run-test', 'menxia', 'head', id, { spec: 'Review', generation: 1 });
    f.as(f.menxia); f.approve(proposal.digest, id); f.as(f.zhongshu);
    f.w.launch('run-test', 'shangshu', 'head', id, { spec: 'Coordinate', generation: 1 });
    f.as(f.shangshu); f.w.launch('run-test', 'bingbu', 'head', id, { spec: 'Implement', generation: 1 }); f.as(f.zhongshu);
  }
  f.as(f.bingbu); const vfx = f.launch('W-002', { resources: ['vite-5216'] });
  assert.throws(() => f.launch('W-003', { resources: ['vite-5216'] }), new RegExp(`W-002 bingbu/executor 操作 ${vfx.operation.id}（共用工具資源 vite-5216）`));
  assert.equal(f.launch('W-003', { resources: ['vite-5217'] }).confirmed, true);
});

test('a wildcard tool resource and unknown ranges are named as such', t => {
  const f = fixture(t);
  f.root(); f.w.add('run-test', { id: 'W-002', title: 'Ports', requirement: 'Use every port', reads: ['src/a'], writes: ['src/a'], resources: ['*'], acceptance: ['Check'] });
  f.as(f.zhongshu);
  const proposal = f.w.plan('run-test', 'W-002', { generation: 1, description: 'all ports', reads: ['src/a'], writes: ['src/a'], resources: ['*'] });
  f.w.launch('run-test', 'menxia', 'head', 'W-002', { spec: 'Review', generation: 1 });
  f.as(f.menxia); f.approve(proposal.digest, 'W-002'); f.as(f.zhongshu);
  f.w.launch('run-test', 'shangshu', 'head', 'W-002', { spec: 'Coordinate', generation: 1 });
  f.as(f.shangshu); f.w.launch('run-test', 'bingbu', 'head', 'W-002', { spec: 'Implement', generation: 1 });
  f.as(f.bingbu); f.launch('W-002', { resources: ['*'] });
  f.root(); f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'port' });
  f.as(f.zhongshu);
  const next = f.w.plan('run-test', 'W-001', { generation: 1, description: 'b', reads: ['src/b'], writes: ['src/b'], resources: ['vite-5217'] });
  f.as(f.menxia); f.approve(next.digest);
  f.as(f.bingbu);
  assert.throws(() => f.launch('W-001', { reads: ['src/b'], writes: ['src/b'], resources: ['vite-5217'] }), /在途操作宣告資源 \*，與所有工具資源互斥（本次資源 vite-5217）/);
  assert.throws(() => f.launch('W-001', { reads: ['src/b'], writes: ['src/b'], resources: [], worktree: 'new-child' }), /寫入\/寫入：本次寫入 src\/b，在途寫入 src\/a.*實體範圍未確認/);
});

// Gives W-001 an approved plan that uses resources, so an amendment that drops them must clear the plan.
function withPlanResources(f, resources, description = 'Write src with a dev server') {
  f.root(); f.w.amend('run-test', 'W-001', { generation: 1, resources, reason: 'dev server' });
  f.as(f.zhongshu);
  const proposal = f.w.plan('run-test', 'W-001', { generation: 1, description, reads: ['src'], writes: ['src'], resources, acceptance: ['Check actual output'] });
  f.as(f.menxia); f.approve(proposal.digest);
  f.as(f.bingbu);
  return proposal;
}

test('root amends requirement resources, keeping a covered plan and clearing an uncovered one', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'port' }), /只有原對話/);
  f.root();
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 2, resources: ['vite-5217'], reason: 'port' }), /工作世代不符/);
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], title: 'x', reason: 'port' }), /只接受 generation、resources、reads、extraReads、acceptance、requirement、basis、userQuote、reason/);
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, reason: 'nothing' }), /至少須提供 resources、reads、extraReads 或 acceptance/);
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'] }), /缺少 reason/);
  // The plan uses no resource, so it still fits and keeps its approval.
  const kept = f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'vite-5216 is used by W-002' });
  const run = f.w.run('run-test'), item = run.items['W-001'];
  assert.deepEqual(item.resources, ['vite-5217']);
  assert.equal(item.plan.digest, f.proposal.digest);
  assert.equal(kept.amendment.clearedPlan, null);
  assert.deepEqual(run.history.at(-1), { ...kept.amendment });
  assert.equal(run.history.at(-1).action, 'amend');
  assert.deepEqual(run.history.at(-1).changes, { resources: { from: [], to: ['vite-5217'] } });
  f.as(f.bingbu); f.launch('W-001', { reads: [], writes: ['src/kept.txt'] });
});

test('an amendment that drops a resource the plan uses clears the plan', t => {
  const f2 = fixture(t), used = withPlanResources(f2, ['vite-5216']);
  f2.root();
  const cleared = f2.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'vite-5216 is used by W-002' });
  const run = f2.w.run('run-test'), item = run.items['W-001'];
  assert.equal(item.plan, null);
  assert.equal(item.generation, 1);
  assert.equal(cleared.amendment.clearedPlan.digest, used.digest);
  f2.as(f2.bingbu);
  assert.throws(() => f2.launch(), /必須有中書送審方案/);
  f2.as(f2.zhongshu);
  const proposal = f2.w.plan('run-test', 'W-001', { generation: 1, description: 'New port', reads: ['src'], writes: ['src'], resources: ['vite-5217'] });
  f2.as(f2.bingbu); assert.throws(() => f2.launch(), /缺少門下對目前方案的正式核可/);
  f2.as(f2.menxia); f2.approve(proposal.digest);
  f2.as(f2.bingbu); assert.equal(f2.launch('W-001', { resources: ['vite-5217'] }).operation.resources[0], 'vite-5217');
});

test('a plan keeps every requirement acceptance condition word for word and may only add', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  const plan = acceptance => f.w.plan('run-test', 'W-001', { generation: 1, description: `plan ${acceptance}`, reads: ['src'], writes: ['src'], acceptance });
  assert.throws(() => plan(['Looks fine']), /原文保留需求的每一條.*缺少：「Check actual output」.*work amend/);
  assert.throws(() => plan(['check actual output']), /缺少：「Check actual output」/);
  assert.deepEqual(plan(['Check actual output', 'Build passes']).acceptance, ['Check actual output', 'Build passes']);
  // An omitted acceptance takes the requirement's.
  assert.deepEqual(plan(undefined).acceptance, ['Check actual output']);
});

test("root amends acceptance: dropping or rewording needs the user's words, adding clears a plan without it", t => {
  const f = fixture(t);
  f.root();
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, acceptance: ['Looks fine'], reason: 'reworded' }), /缺少 userQuote/);
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, acceptance: [], reason: 'none' }), /工作必須有驗收條件/);
  assert.equal(f.w.run('run-test').items['W-001'].plan.digest, f.proposal.digest);
  const added = f.w.amend('run-test', 'W-001', { generation: 1, acceptance: ['Check actual output', 'Build passes'], reason: 'user asked for a build check' });
  assert.equal(added.amendment.userQuote, null);
  assert.equal(added.amendment.clearedPlan.digest, f.proposal.digest);
  assert.equal(f.w.run('run-test').items['W-001'].plan, null);
  const quote = '使用者 12/11：輸出不用再核';
  const dropped = f.w.amend('run-test', 'W-001', { generation: 1, acceptance: ['Build passes'], userQuote: quote, reason: 'user dropped it' });
  assert.deepEqual(dropped.amendment.changes.acceptance, { from: ['Check actual output', 'Build passes'], to: ['Build passes'] });
  assert.equal(f.w.run('run-test').history.at(-1).userQuote, quote);
  const current = f.w.show('run-test','W-001').items[0];
  assert.equal(current.acceptanceUpdated.sequence, dropped.amendment.sequence);
  assert.equal(current.originalTitle, f.w.run('run-test').items['W-001'].title);
  assert.match(current.title, /user dropped it/);
  assert.equal(workflowBoard('codex:workflow','run-test')[0].items[0].title,current.title);
  assert.deepEqual(current.acceptance,['Build passes']);
  f.as(f.zhongshu);
  assert.deepEqual(f.w.plan('run-test', 'W-001', { generation: 1, description: 'after amend', reads: ['src'], writes: ['src'], acceptance: ['Build passes'] }).acceptance, ['Build passes']);
});

test('a new Run takes the quiet items at once; a busy item waits in the old Run and moves when its work ends', t => {
  const f = fixture(t);
  f.root(); f.add('W-002'); f.add('W-003');
  f.as(f.zhongshu); const second = f.w.plan('run-test', 'W-002', { generation: 1, description: 'After W-003', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'], dependencies: ['W-003'] });
  f.as(f.bingbu); const running = f.launch();
  // W-003 closed in the old Run: it comes along only because W-002's plan depends on it.
  const stateFile = path.join(process.env.EDICT_HOME, 'workflow.json'), db = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  db.runs['run-test'].items['W-003'].done = true; fs.writeFileSync(stateFile, JSON.stringify(db));
  f.runtime.open = () => 'run-next';
  f.root();
  askReview(f.w, 'run-test', 'First?', null, ['W-002']);
  askReview(f.w, 'run-test', 'Second?', null, ['W-001']);
  const receipt = f.w.receive('run-test', 'Do not forget this');
  const { resting } = f.w.remindRest('run-test', true);
  const opened = f.w.open('Next goal', 'run-test');
  assert.deepEqual(opened.resting, resting);
  assert.deepEqual(opened.userQuestion.blocks, ['W-002']);
  assert.deepEqual(opened.laterQuestions[0].blocks, ['W-001']);
  assert.equal(f.w.requests('run-next').rows[0].id, receipt.id);
  assert.equal(f.w.run('run-test').userQuestion, undefined);
  assert.equal(f.w.remindRest('run-next', false).released, true);
  assert.equal(f.w.remindAnswer('run-next', 'A1: yes').next.number, 2);
  assert.equal(askReview(f.w, 'run-next', 'Third?').userQuestion.number, 3);
  assert.deepEqual([opened.carried.items, opened.carried.dependencyOnly, opened.carried.waiting.map(x => x.work)], [['W-002'], ['W-003'], ['W-001']]);
  assert.match(opened.carried.waiting[0].blockers[0], /執行代理 bingbu/);
  assert.equal(f.w.run('run-next').items['W-002'].plan.digest, second.digest);
  assert.equal(f.w.run('run-next').items['W-003'].done, true);
  // The held item takes no new work in the old Run.
  f.as(f.bingbu); assert.throws(() => f.launch(), /W-001 等待移到 run-next/);
  f.root(); assert.match(f.w.taijian('run-next').body, /仍有項目等待在途工作結束後搬入：W-001/);
  f.runtime.rows.find(x => x.dispatchId === running.member.dispatchId).state = 'succeeded'; f.w.sync('run-test');
  const later = f.w.carry('run-test');
  assert.deepEqual([later.items, later.approved, later.waiting], [['W-001'], ['W-001'], []]);
  const next = f.w.run('run-next'), old = f.w.run('run-test');
  assert.equal(next.resting, null);
  assert.deepEqual([next.userQuestion.number, ...next.laterQuestions.map(q => q.number)], [2, 3]);
  assert.deepEqual(next.userQuestion.blocks, ['W-001']);
  assert.deepEqual(next.items['W-001'].acceptance, ['Check actual output']);
  assert.equal(next.decisions.find(x => x.work === 'W-001').carriedFrom.run, 'run-test');
  assert.deepEqual([old.items['W-001'].movedTo, old.carryTo], ['run-next', null]);
  assert.throws(() => f.w.control('run-test', 'restart', 'W-001'), /已移到 run-next/);
  assert.throws(() => f.w.carry('run-test'), /已全部移到 run-next/);
});

test('root changes the Run objective with the user\'s words; the reminder and handoff use it', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  assert.throws(() => f.w.setObjective('run-test', 'New goal', 'Do the new goal'), /只有目前協調此 Run 的對話/);
  f.root();
  assert.throws(() => f.w.setObjective('run-test', 'New goal'), /使用者原話/);
  assert.equal(f.w.show('run-test','W-001').objective,'Test independent work');
  const changed = f.w.setObjective('run-test', 'New goal', 'Do the new goal');
  const scoped = f.w.show('run-test','W-001');
  assert.equal(scoped.objective,'New goal');
  assert.ok(Date.parse(scoped.objectiveUpdatedAt));
  assert.ok(!JSON.stringify(scoped).includes('Do the new goal'));
  assert.equal(changed.objective, 'New goal');
  assert.throws(() => f.w.setObjective('run-test', 'New goal', 'again'), /相同/);
  assert.equal(f.w.taijian('run-test').objective, 'New goal');
  const record = f.w.run('run-test').history.at(-1);
  assert.deepEqual([record.action, record.previous, record.userQuote], ['objective-amend', changed.previous, 'Do the new goal']);
});

test('only the root creates work items, and each records who created it', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  assert.throws(() => f.w.add('run-test', { id: 'W-009', title: 'Split', requirement: 'Split part', acceptance: ['Looser check'] }), /只有原對話（太子）可以建立工作項目.*分工表/);
  f.root(); f.add('W-002');
  assert.equal(f.w.run('run-test').items['W-002'].createdBy, 'root');
});

test('翰林學士 takes the root errands straight, edits at most three claimed files, and sends 待詔 without a plan', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.project, 'src', 'a.txt'), 'a');
  f.root();
  const opened = f.w.launch('run-test', 'hanlin', 'head', undefined, { spec: '請複審 W-001' });
  const hanlin = opened.member;
  assert.doesNotMatch(opened.operation.spec, /W-001/);
  assert.equal(hanlin.title, '翰林學士');
  for (const kind of ['handoff', 'report']) {
    assert.throws(() => f.w.message('run-test', hanlin.id, undefined, '請驗收W-001的成果', undefined, undefined, kind), /翰林不承接/);
  }
  // Without new, ensure keeps the one 翰林學士; with new, the root opens more for unrelated errands, up to the limit.
  assert.equal(f.w.launch('run-test', 'hanlin', 'head', undefined, { spec: 'x' }).member.id, hanlin.id);
  const more = [1, 2, 3].map(() => f.w.launch('run-test', 'hanlin', 'head', undefined, { spec: 'x', new: true }).member.id);
  assert.equal(new Set([hanlin.id, ...more]).size, 4);
  assert.throws(() => f.w.launch('run-test', 'hanlin', 'head', undefined, { spec: 'x', new: true }), /翰林學士已有 4 位（上限 4）/);
  const zhongshu = f.w.launch('run-test', 'zhongshu', 'head', undefined, { spec: 'x' }).member.id;
  assert.equal(f.w.launch('run-test', 'zhongshu', 'head', undefined, { spec: 'x', new: true }).member.id, zhongshu, 'only 翰林學士 opens another');
  const unrelated = f.w.message('run-test', more[2].slice(0, 8), undefined, 'An unrelated question');
  assert.equal(unrelated.state, 'delivered');
  assert.throws(() => f.w.launch('run-test', 'hanlin', 'head', 'W-001', { spec: 'x', generation: 1 }), /翰林學士不處理工作項目/);
  assert.throws(() => f.w.message('run-test', 'ffffffff', undefined, 'x'), /找不到成員 ffffffff/);
  assert.throws(() => f.w.message('run-test', hanlin.id.slice(0, 4), undefined, 'x'), /找不到成員/);
  // The board's member column shows 8 characters; that prefix reaches the member.
  const errand = f.w.message('run-test', hanlin.id.slice(0, 8), undefined, 'Check what src/a.txt says and fix its typo');
  assert.equal(errand.state, 'delivered');
  assert.deepEqual(f.w.requests('run-test').rows.map(x => x.viaHanlin), [unrelated.id, errand.id]);
  // The root's CLI path: an item names the errand 翰林學士 sent back, or the user's words.
  const item = (id, extra) => f.w.add('run-test', { id, title: id, requirement: 'x', acceptance: ['x'], ...extra }, { requireRoute: true });
  assert.throws(() => item('W-R1'), /必須帶 reason、viaHanlin 或 userQuote/);
  assert.deepEqual(item('W-R0', { reason: '面板要重新設計' }).route, { reason: '面板要重新設計' });
  assert.throws(() => item('W-R1', { viaHanlin: f.started?.operation?.id ?? 'nope' }), /不是太子已送達翰林學士/);
  assert.deepEqual(item('W-R1', { viaHanlin: errand.id }).route, { viaHanlin: errand.id });
  assert.deepEqual(f.w.requests('run-test').rows.map(x => x.viaHanlin), [unrelated.id]);
  assert.throws(() => item('W-R2', { viaHanlin: errand.id }), /已用於 W-R1/);
  assert.deepEqual(item('W-R2', { userQuote: '這個走完整流程' }).route, { userQuote: '這個走完整流程' });
  f.as(hanlin);
  assert.throws(() => f.w.hanlinClaim('run-test', ['src']), /最多改 3 個檔案，不接受目錄/);
  assert.throws(() => f.w.hanlinClaim('run-test', ['src/a.txt', 'src/b.txt', 'src/c.txt', 'src/d.txt']), /最多改 3 個檔案/);
  assert.deepEqual(f.w.hanlinClaim('run-test', ['src/a.txt']).writes, ['src/a.txt']);
  assert.deepEqual(f.w.hanlinClaim('run-test', ['src/b.txt', 'src/a.txt']).writes, ['src/a.txt', 'src/b.txt']);
  assert.throws(() => f.w.hanlinClaim('run-test', ['src/c.txt', 'src/d.txt']), /最多改 3 個檔案/);
  // The claimed files block any other writer until the errand settles.
  f.as(f.bingbu);
  assert.throws(() => f.launch(), /衝突/);
  f.as(hanlin);
  assert.throws(() => f.w.launch('run-test', 'bingbu', 'executor', undefined, { spec: 'x', writes: ['src/c.txt'] }), /只能建立自己省部的執行代理/);
  assert.throws(() => f.w.launch('run-test', 'hanlin', 'executor', 'W-001', { spec: 'x', generation: 1 }), /翰林學士不處理工作項目/);
  assert.throws(() => f.w.launch('run-test', 'hanlin', 'executor', undefined, { spec: 'x', writes: ['src/1', 'src/2', 'src/3', 'src/4'] }), /最多改 3 個檔案/);
  const daizhao = f.w.launch('run-test', 'hanlin', 'executor', undefined, { spec: 'Rename the helper in src/c.txt', writes: ['src/c.txt'] });
  assert.equal(daizhao.member.title, '待詔');
  assert.deepEqual(daizhao.operation.writes, ['src/c.txt']);
  const lookup = f.w.launch('run-test', 'hanlin', 'executor', undefined, { spec: 'Read the docs and report' });
  assert.deepEqual(lookup.operation.writes, []);
  for (const x of [lookup, daizhao]) f.runtime.rows.find(row => row.dispatchId === x.member.dispatchId).state = 'succeeded';
  for (const row of f.runtime.rows.filter(x => x.dispatchId === hanlin.dispatchId)) row.state = 'succeeded';
  f.root(); f.w.sync('run-test');
  f.as(hanlin);
  f.w.message('run-test', lookup.member.id, undefined, 'Also check the changelog');
  // Once the errand settles its files are free for the full flow again.
  f.as(f.bingbu);
  assert.ok(f.launch().operation);
  assert.throws(() => { f.as(f.zhongshu); f.w.message('run-test', hanlin.id, undefined, 'Plan this'); }, /不允許此跨省部或越級交接/);
});

test('刑部 gets at most three checks per plan revision, new or continued; a changed plan opens new rounds', t => {
  const f = fixture(t);
  const verify = () => {
    f.as(f.xingbu);
    const v = f.w.launch('run-test', 'xingbu', 'executor', 'W-001', { spec: 'Verify src', generation: 1, phase: 'verification', reads: ['src'] });
    f.runtime.rows.find(x => x.dispatchId === v.member.dispatchId).state = 'succeeded';
    f.root(); f.w.sync('run-test');
    return v;
  };
  verify(); verify(); const last = verify();
  assert.throws(verify, /已派刑部驗收 3 次，達上限 3.*root 問使用者.*門下重審/);
  f.as(f.xingbu);
  assert.throws(() => f.w.message('run-test', last.member.id, 'W-001', 'Check again', undefined, 1), /達上限 3/);
  f.as(f.zhongshu);
  const next = f.w.plan('run-test', 'W-001', { generation: 1, description: 'Write src/result.txt another way', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'] });
  f.as(f.menxia); f.approve(next.digest);
  assert.equal(verify().operation.revision, next.revision);
});

test('an amendment equal to the current requirement changes nothing', t => {
  const f = fixture(t);
  f.root();
  const history = f.w.run('run-test').history.length;
  const same = f.w.amend('run-test', 'W-001', { generation: 1, resources: [], reads: ['src'], reason: 'resubmitted' });
  assert.equal(same.amendment, null);
  const item = f.w.run('run-test').items['W-001'];
  assert.equal(item.plan.digest, f.proposal.digest);
  assert.equal(item.revision, f.proposal.revision);
  assert.equal(f.w.run('run-test').history.length, history);
});

test('amend refuses to clear a plan whose generation already has a delivered result', t => {
  const f = fixture(t); withPlanResources(f, ['vite-5216']);
  const started = f.launch('W-001', { reads: [], writes: ['src/a.txt'], resources: ['vite-5216'] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'A delivered');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'settled');
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'port' }), /已有交付成果.*control cancel／restart/);
  assert.ok(f.w.run('run-test').items['W-001'].result);
  assert.ok(f.w.run('run-test').items['W-001'].plan);
  // Adding a resource keeps the plan, so the delivered result stays valid.
  const widened = f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5216', 'vite-5217'], reason: 'second port' });
  assert.equal(widened.amendment.clearedPlan, null);
  assert.ok(f.w.run('run-test').items['W-001'].result);
});

test('a result from an earlier revision of the generation does not block amend', t => {
  const f = fixture(t); withPlanResources(f, ['vite-5216']);
  const started = f.launch('W-001', { reads: [], writes: ['src/a.txt'] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'A delivered');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  const revision = f.w.run('run-test').items['W-001'].revision;
  f.as(f.zhongshu); f.w.plan('run-test', 'W-001', { generation: 1, description: 'Replanned', reads: ['src'], writes: ['src'], resources: ['vite-5216'] });
  const replanned = f.w.run('run-test').items['W-001'];
  assert.equal(replanned.result, null); assert.equal(replanned.revision, revision + 1);
  f.root();
  const amended = f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'port' });
  assert.deepEqual(amended.item.resources, ['vite-5217']);
  assert.equal(amended.item.revision, revision + 2);
});

test('amend bumps the revision so a settled stale executor result is archived only', t => {
  const f = fixture(t); withPlanResources(f, ['vite-5216']);
  const started = f.launch('W-001', { reads: [], writes: ['src/a.txt'] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  const before = f.w.run('run-test').items['W-001'].revision;
  for (const input of [null, ['vite-5217'], 'vite-5217']) assert.throws(() => f.w.amend('run-test', 'W-001', input), /需求修訂輸入必須是 JSON 物件/);
  f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'port' });
  const item = f.w.run('run-test').items['W-001'];
  assert.equal(item.revision, before + 1); assert.equal(item.plan, null);
  // (resources ['vite-5217'] no longer cover the plan's vite-5216, so the plan is cleared.)
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'late');
  f.as(started.member);
  const late = f.w.result('run-test', started.operation.id, { files: [file] });
  assert.equal(late.archivedOnly, true);
  assert.equal(f.w.run('run-test').items['W-001'].result, null);
});

// Adds an approved item with a bingbu head so executors can be delegated for it.
function approvedItem(f, id, requirement, plan = requirement) {
  f.root(); f.w.add('run-test', { id, title: id, requirement: id, acceptance: ['Check'], ...requirement });
  f.as(f.zhongshu);
  const proposal = f.w.plan('run-test', id, { generation: 1, description: id, ...plan });
  f.w.launch('run-test', 'menxia', 'head', id, { spec: 'Review', generation: 1 });
  f.as(f.menxia); f.approve(proposal.digest, id); f.as(f.zhongshu);
  f.w.launch('run-test', 'shangshu', 'head', id, { spec: 'Coordinate', generation: 1 });
  f.as(f.shangshu); f.w.launch('run-test', 'bingbu', 'head', id, { spec: 'Implement', generation: 1 });
  f.as(f.bingbu);
  return proposal;
}
function otherRoot(f) {
  const other = path.join(f.dir, 'other-worktree');
  fs.mkdirSync(path.join(other, 'src'), { recursive: true }); fs.mkdirSync(path.join(other, 'public'), { recursive: true });
  return other;
}

test('amend replaces the read declarations in either direction but never changes writes', t => {
  const f = fixture(t), other = otherRoot(f);
  f.root();
  assert.deepEqual(f.w.amend('run-test', 'W-001', { generation: 1, reads: ['src/a'], reason: 'narrow' }).amendment.changes.reads.to, ['src/a']);
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, writes: ['src', 'api'], reason: 'more writes' }), /writes 不能修訂/);
  const widened = f.w.amend('run-test', 'W-001', { generation: 1, reads: ['src', 'api', 'vite.config.ts'], extraReads: [{ root: other, reads: ['src'] }], reason: 'needs api and the other worktree' });
  const item = f.w.run('run-test').items['W-001'];
  assert.deepEqual(item.reads, ['src', 'api', 'vite.config.ts']);
  assert.deepEqual(item.writes, ['src']);
  assert.equal(item.extraReads[0].root, fs.realpathSync.native(other));
  // Widening reads never uncovers the plan, so its approval stays.
  assert.equal(item.plan.digest, f.proposal.digest);
  assert.equal(widened.amendment.clearedPlan, null);
  assert.deepEqual(Object.keys(widened.amendment.changes), ['reads', 'extraReads']);
  assert.equal(f.w.amend('run-test', 'W-001', { generation: 1, extraReads: [{ root: other, reads: ['src/a'] }], reason: 'narrow' }).amendment.clearedPlan, null);
  f.w.amend('run-test', 'W-001', { generation: 1, extraReads: [{ root: other, reads: ['src', 'public'] }], reason: 'wider' });
  f.as(f.zhongshu);
  // Reads are declarations, never passed to the agent: a plan may declare more than the requirement; writes may not.
  assert.throws(() => f.w.plan('run-test', 'W-001', { generation: 1, description: 'too wide', reads: ['src'], writes: ['src', 'api'] }), /方案超出需求授權範圍/);
  const plan = f.w.plan('run-test', 'W-001', { generation: 1, description: 'cross root', reads: ['src'], writes: ['src'], extraReads: [{ root: other, reads: ['src'] }] });
  assert.deepEqual(plan.extraReads[0].reads, ['src']);
  // Declaring other reads on the same plan keeps its revision and digest, so 門下 does not review it again.
  const redeclared = f.w.plan('run-test', 'W-001', { generation: 1, description: 'cross root', reads: ['src', 'docs'], writes: ['src'], extraReads: [{ root: other, reads: ['public'] }] });
  assert.deepEqual([redeclared.digest, redeclared.revision, redeclared.reads], [plan.digest, plan.revision, ['src', 'docs']]);
  f.as(f.menxia); f.approve(plan.digest);
  f.as(f.bingbu);
  // A delegation may declare any reads; its writes stay within the approved plan.
  assert.throws(() => f.launch('W-001', { reads: ['docs'], writes: ['api'] }), /委派超出已核可範圍/);
  assert.equal(f.launch('W-001', { reads: ['api'], writes: ['src/b.txt'], extraReads: [{ root: other, reads: ['public'] }] }).confirmed, true);
  assert.equal(f.launch('W-001', { reads: ['src'], writes: ['src/a.txt'] }).operation.extraReads[0].reads[0], 'public');
});

test('extraReads accept only existing absolute directories with contained relative reads', t => {
  const f = fixture(t), other = otherRoot(f);
  f.root();
  const add = extraReads => f.w.add('run-test', { id: `W-${Math.random()}`, title: 'x', requirement: 'x', reads: ['src'], writes: [], extraReads, acceptance: ['Check'] });
  assert.throws(() => add([{ root: 'other-worktree', reads: ['src'] }]), /必須是既有目錄的絕對路徑/);
  assert.throws(() => add([{ root: path.join(f.dir, 'missing'), reads: ['src'] }]), /不存在/);
  assert.throws(() => add([{ root: path.join(f.proof), reads: ['src'] }]), /不是目錄/);
  for (const escape of ['../project/src', '/etc', 'C:/x', 'src/*'])
    assert.throws(() => add([{ root: other, reads: [escape] }]), /工作範圍只接受專案相對路徑或單獨的 \*/);
  assert.throws(() => add([{ root: other, reads: [] }]), /不可為空/);
  assert.throws(() => add([{ root: other, reads: ['src'], writes: ['src'] }]), /只接受 root 與 reads/);
  assert.throws(() => add({ root: other, reads: ['src'] }), /物件陣列/);
  const item = add([{ root: other + path.sep, reads: ['src'] }, { root: other, reads: ['public'] }]);
  assert.deepEqual(item.extraReads, [{ root: fs.realpathSync.native(other), reads: ['src', 'public'] }]);
});

test('UNC and drive-letter spellings of one extraReads root are the same root', t => {
  const f = fixture(t), other = fs.realpathSync.native(otherRoot(f));
  const drive = /^([A-Za-z]):\\(.*)$/.exec(other);
  const unc = drive && `\\\\localhost\\${drive[1]}$\\${drive[2]}`;
  if (process.platform !== 'win32' || !unc || !fs.existsSync(unc)) return t.skip('administrative share \\\\localhost\\<drive>$ unavailable');
  approvedItem(f, 'W-002', { reads: ['src'], writes: [], extraReads: [{ root: other, reads: ['src', 'public'] }] }, { reads: ['src'], writes: [], extraReads: [{ root: unc, reads: ['src'] }] });
  assert.equal(f.w.launch('run-test', 'bingbu', 'executor', 'W-002', { spec: 'Read via share', generation: 1, extraReads: [{ root: unc, reads: ['src'] }] }).confirmed, true);
  f.root();
  const merged = f.w.add('run-test', { id: 'W-003', title: 'x', requirement: 'x', reads: ['src'], writes: [], extraReads: [{ root: other, reads: ['src'] }, { root: unc, reads: ['public'] }], acceptance: ['Check'] });
  assert.deepEqual(merged.extraReads, [{ root: other, reads: ['src', 'public'] }]);
  f.w.amend('run-test', 'W-003', { generation: 1, extraReads: [{ root: unc, reads: ['src', 'public', 'docs'] }], reason: 'share spelling' });
});

test('a cross-root verification read conflicts with a writer in that root and passes disjoint ranges', t => {
  const f = fixture(t), other = otherRoot(f);
  approvedItem(f, 'W-002', { reads: ['src'], writes: ['src'] });
  const writer = f.launch('W-002', { reads: [], writes: ['src'], worktree: `path:${other}` });
  approvedItem(f, 'W-003', { reads: ['src/docs'], writes: [], extraReads: [{ root: other, reads: ['src', 'public'] }] });
  const verify = extraReads => f.w.launch('run-test', 'bingbu', 'executor', 'W-003', { spec: 'Verify against the other worktree', generation: 1, phase: 'verification', extraReads });
  const error = (() => { try { verify([{ root: other, reads: ['src'] }]); } catch (e) { return e; } })();
  assert.match(error.message, new RegExp(`W-002 bingbu/executor 操作 ${writer.operation.id}`));
  assert.match(error.message, /讀取\/寫入：本次讀取 src\/docs, .*other-worktree\/src，在途寫入 src/);
  assert.equal(verify([{ root: other, reads: ['public'] }]).confirmed, true);
  // An implementation lookup of the same root claims nothing.
  assert.equal(f.w.launch('run-test', 'bingbu', 'executor', 'W-003', { spec: 'Look up the other worktree', generation: 1, extraReads: [{ root: other, reads: ['src'] }] }).confirmed, true);
});

test('git metadata resources are canonicalised so one common dir is exclusive', t => {
  const f = fixture(t), common = path.join(f.dir, 'repo.git');
  fs.mkdirSync(path.join(common, 'worktrees', 'urchin'), { recursive: true });
  fs.writeFileSync(path.join(common, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(common, 'worktrees', 'urchin', 'HEAD'), 'ref: refs/heads/x\n');
  fs.writeFileSync(path.join(common, 'worktrees', 'urchin', 'commondir'), '../..\n');
  f.root();
  const add = resources => f.w.add('run-test', { id: `W-${Math.random()}`, title: 'x', requirement: 'x', reads: ['src'], writes: [], resources, acceptance: ['Check'] });
  assert.throws(() => add(['git:relative/.git']), /必須是既有目錄的絕對路徑/);
  assert.throws(() => add([`git:${path.join(f.dir, 'missing.git')}`]), /不存在/);
  assert.throws(() => add([`git:${f.project}`]), /git common dir/);
  assert.throws(() => add([`git:${path.join(common, 'worktrees', 'urchin')}`]), /單一工作樹的 git dir/);
  const canonical = `git:${fs.realpathSync.native(common).replaceAll('\\', '/')}`;
  assert.deepEqual(add([`git:${common}${path.sep}`, 'vite-5216']).resources, [canonical, 'vite-5216']);
  approvedItem(f, 'W-002', { reads: ['src/a'], writes: ['src/a'], resources: [`git:${common}`] });
  const commit = f.launch('W-002', { resources: [`git:${common}`] });
  approvedItem(f, 'W-003', { reads: ['src/b'], writes: ['src/b'], resources: [`git:${common.replaceAll('\\', '/')}/`] });
  assert.throws(() => f.launch('W-003', { resources: [`git:${common.replaceAll('\\', '/')}/`] }), new RegExp(`操作 ${commit.operation.id}（共用工具資源 git:`));
});

test('amend is refused while an executor of the generation is outstanding and after closure', t => {
  const f = fixture(t); withPlanResources(f, ['vite-5216']); f.launch();
  f.root();
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5217'], reason: 'port' }), /在途或未確認的執行代理/);
  // An amendment that keeps the plan covered does not disturb the in-flight executor.
  assert.equal(f.w.amend('run-test', 'W-001', { generation: 1, resources: ['vite-5216', 'vite-5217'], reason: 'port' }).amendment.clearedPlan, null);
  f.w.add('run-test', { id: 'W-002', title: 'Design only', requirement: 'Design', reads: ['src'], writes: [], resources: [], acceptance: ['Design reviewed'] });
  f.as(f.zhongshu);
  const proposal = f.w.plan('run-test', 'W-002', { generation: 1, description: 'Design', reads: ['src'], writes: [] });
  f.w.launch('run-test', 'menxia', 'head', 'W-002', { spec: 'Review W-002', generation: 1 });
  f.as(f.menxia);
  f.w.review('run-test', 'W-002', { generation: 1, kind: 'plan-approval', digest: proposal.digest, verdict: 'approved', evidence: [f.proof] });
  f.w.review('run-test', 'W-002', { generation: 1, kind: 'closure-confirmation', digest: proposal.digest, verdict: 'approved', evidence: [f.proof] });
  f.root();
  assert.throws(() => f.w.amend('run-test', 'W-002', { generation: 1, resources: ['x'], reason: 'late' }), /已結案/);
  f.w.control('run-test', 'cancel', 'W-001');
  assert.throws(() => f.w.amend('run-test', 'W-001', { generation: 1, resources: ['x'], reason: 'late' }), /已結案、取消/);
});

test('unknown native start is durable, keeps its slot and is never automatically retried', t => {
  const f = fixture(t); const calls = f.runtime.calls.length;
  f.runtime.start = () => { f.runtime.calls.push('unknown'); throw new Error('response lost'); };
  assert.throws(() => f.launch(), /response lost/);
  assert.equal(f.runtime.calls.length, calls + 1);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.position === 'executor');
  assert.equal(op.state, 'unknown'); assert.ok(op.requestId);
  assert.throws(() => f.launch(), /範圍衝突/);
});

test('a review evidence file rewritten later keeps the recorded decision and its original digest', t => {
  const f = fixture(t);
  const recorded = f.w.run('run-test').decisions.findLast(x => x.kind === 'plan-approval').evidence[0].digest;
  // A reviewer reusing one report path for the next item must not void this approval.
  fs.writeFileSync(f.proof, 'W-002 review');
  assert.equal(f.launch().confirmed, true);
  assert.equal(f.w.run('run-test').decisions.findLast(x => x.kind === 'plan-approval').evidence[0].digest, recorded);
});

test('a resubmitted identical plan keeps approval and the in-flight executor result', t => {
  const f = fixture(t), started = f.launch('W-001', { reads: [], writes: ['src/a.txt'] });
  f.as(f.zhongshu);
  const again = f.w.plan('run-test', 'W-001', { generation: 1, description: 'Write src/result.txt', reads: ['src'], writes: ['src'], acceptance: ['Check actual output'] });
  assert.equal(again.digest, f.proposal.digest); assert.equal(again.revision, f.proposal.revision);
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'delivered');
  f.as(started.member);
  assert.equal(f.w.result('run-test', started.operation.id, { files: [file] }).archivedOnly, false);
});

test('an integrator rewriting an earlier output yields one current digest that can be accepted and closed', t => {
  const f = fixture(t), file = path.join(f.project, 'src/a.txt');
  const a = f.launch('W-001', { reads: [], writes: ['src/a.txt'] });
  fs.writeFileSync(file, 'first draft');
  f.as(a.member); f.w.result('run-test', a.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === a.member.dispatchId).state = 'succeeded'; f.root(); f.w.sync('run-test');
  f.as(f.bingbu); const b = f.launch('W-001', { reads: ['src'], writes: ['src/a.txt'] });
  fs.writeFileSync(file, 'integrated');
  f.as(b.member); const bundle = f.w.result('run-test', b.operation.id, { files: [file] }).result;
  assert.equal(bundle.files.length, 1);
  f.runtime.rows.find(x => x.dispatchId === b.member.dispatchId).state = 'succeeded'; f.root(); f.w.sync('run-test');
  f.as(f.xingbu); f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: bundle.digest, verdict: 'approved', evidence: [f.proof] });
  f.as(f.shangshu); f.w.message('run-test', f.menxia.id, 'W-001', 'Integrated', undefined, 1, 'handoff', false, false, false, undefined, bundle.digest);
  // Content changed after acceptance still blocks closure.
  fs.writeFileSync(file, 'edited after acceptance');
  f.as(f.menxia);
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: bundle.digest, verdict: 'approved', evidence: [f.proof] }), /缺少有效方案、完整交付或成果/);
  fs.writeFileSync(file, 'integrated');
  f.w.review('run-test', 'W-001', { generation: 1, kind: 'closure-confirmation', digest: bundle.digest, verdict: 'approved', evidence: [f.proof] });
  assert.equal(f.w.run('run-test').items['W-001'].done, true);
});

test('a reviewer cannot replace engineering output with its own submission', t => {
  const f = fixture(t), op = Object.values(f.w.run('run-test').operations).find(x => x.memberId === f.xingbu.id);
  const file = path.join(f.dir, 'fake-output'); fs.writeFileSync(file, 'not an implementation');
  f.as(f.xingbu);
  assert.throws(() => f.w.result('run-test', op.id, { files: [file] }), /只有實作執行代理/);
  assert.equal(f.w.run('run-test').items['W-001'].result, null);
});

test('one delivered implementation cannot hide a failed necessary implementation', t => {
  const f = fixture(t);
  const a = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const b = f.launch('W-001', { writes: ['src/b.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'A delivered');
  f.as(a.member); const bundle = f.w.result('run-test', a.operation.id, { files: [file] }).result;
  f.runtime.rows.find(x => x.dispatchId === a.member.dispatchId).state = 'succeeded';
  Object.assign(f.runtime.rows.find(x => x.dispatchId === b.member.dispatchId), { state: 'failed', terminalState: 'released' });
  f.root(); f.w.sync('run-test'); f.as(f.xingbu);
  assert.throws(() => f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: bundle.digest, verdict: 'approved', evidence: [f.proof] }), /必要實作委派/);
});

test('continuation replaces its contribution and claims resources before native send', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  f.runtime.send = (runId, oldId, body, requestId) => {
    const snapshot = f.w.run(runId), sending = Object.values(snapshot.operations).findLast(x => x.operationKind === 'continuation');
    assert.equal(sending.state, 'submitted'); assert.equal(sending.dispatchId, undefined); assert.equal(sending.native, undefined);
    const prior=f.runtime.actor; f.root(); f.w.sync(runId); f.runtime.actor=prior;
    assert.equal(f.w.run(runId).operations[sending.id].state, 'submitted');
    f.runtime.rows.push({ dispatchId: 'dispatch-followup', state: 'ready' });
    return { dispatchId: 'dispatch-followup', taskId: 'task-followup', runId };
  };
  f.as(f.bingbu); const sent = f.w.message('run-test', started.member.id, 'W-001', 'Fix same scope', undefined, 1);
  assert.equal(sent.state, 'delivered');
  fs.writeFileSync(file, 'v2'); f.as(f.w.run('run-test').members[started.member.id]);
  const bundle = f.w.result('run-test', sent.id, { files: [file] }).result;
  assert.equal(bundle.contributions.length, 1);
  assert.equal(bundle.contributions[0].operationId, sent.id);
  f.runtime.rows.find(x => x.dispatchId === 'dispatch-followup').state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.xingbu);
  f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: bundle.digest, verdict: 'approved', evidence: [f.proof] });
});

test('a verification continuation keeps the delivered result, sync restores a cleared one, an implementation continuation still clears it', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); const delivered = f.w.result('run-test', started.operation.id, { files: [file] }).result;
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  f.as(f.xingbu); const verifier = f.w.launch('run-test', 'xingbu', 'executor', 'W-001', { spec: 'Verify src', generation: 1, phase: 'verification', reads: ['src'] });
  f.runtime.rows.find(x => x.dispatchId === verifier.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  const followUp = id => (runId) => { f.runtime.rows.push({ dispatchId: id, state: 'ready' }); return { dispatchId: id, taskId: `task-${id}`, runId }; };
  f.runtime.send = followUp('dispatch-reverify');
  f.as(f.xingbu); const sent = f.w.message('run-test', verifier.member.id, 'W-001', 'Re-verify the page', undefined, 1);
  assert.equal(sent.state, 'delivered');
  assert.equal(f.w.run('run-test').items['W-001'].result.digest, delivered.digest);
  // An item cleared by an earlier release is rebuilt from the intact contributions on sync, once.
  // Write the file directly: committing this state through Edict would trip the invariant check.
  const stateFile = path.join(process.env.EDICT_HOME, 'workflow.json'), db = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  db.runs['run-test'].items['W-001'].result = null; fs.writeFileSync(stateFile, JSON.stringify(db));
  f.root(); const synced = f.w.sync('run-test');
  assert.deepEqual(synced.restored, [{ work: 'W-001', files: 1, digest: delivered.digest }]);
  assert.equal(f.w.run('run-test').items['W-001'].result.digest, delivered.digest);
  assert.equal(f.w.sync('run-test').restored, undefined);
  // An implementation continuation owes a new delivery, so sync leaves the item empty until it is submitted.
  f.runtime.rows.find(x => x.dispatchId === 'dispatch-reverify').state = 'succeeded'; f.w.sync('run-test');
  f.runtime.send = followUp('dispatch-fix');
  f.as(f.bingbu); f.w.message('run-test', started.member.id, 'W-001', 'Fix same scope', undefined, 1);
  assert.equal(f.w.run('run-test').items['W-001'].result, null);
  f.root(); assert.equal(f.w.sync('run-test').restored, undefined);
  assert.equal(f.w.run('run-test').items['W-001'].result, null);
});

test('cancel before late start receipt persists and runs the authorized stop once accepted', t => {
  const f = fixture(t); let stopped=0;
  f.runtime.onStart = () => { const prior=f.runtime.actor; f.root(); f.w.control('run-test', 'cancel', 'W-001'); f.runtime.actor=prior; };
  const stop = f.runtime.stop.bind(f.runtime);
  f.runtime.stop = (...args) => { stopped++; return stop(...args); };
  const started = f.launch();
  assert.equal(stopped, 1);
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'settled');
  assert.equal(f.w.run('run-test').items['W-001'].cancelled, true);
});

test('failed with live or unverifiable resources retains claims and cancellation remains pending', t => {
  const f = fixture(t), started = f.launch();
  Object.assign(f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId), { state: 'failed', terminalState: 'retained', projection: { liveness: { verdict: 'unverifiable' } } });
  f.root(); f.w.sync('run-test');
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'accepted');
  f.runtime.stop = () => ({ state: 'failed', terminalState: 'retained' });
  f.w.control('run-test', 'cancel', 'W-001');
  assert.match(f.w.show('run-test').items[0].controlResult, /仍有在途/);
  assert.throws(() => f.w.control('run-test', 'restart', 'W-001'), /在途/);
});

function failedFollowUpFixture(t, state = 'failed') {
  const f = fixture(t), started = f.launch();
  const original = f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId);
  Object.assign(original, { runId: 'run-test', taskId: started.operation.taskId, state,
    agentTerminalHandle: 'term-member', projection: { liveness: { verdict: 'unverifiable' } } });
  const followUp = { dispatchId: 'native-follow-up', taskId: 'follow-task', runId: 'run-test',
    state: 'succeeded', agentTerminalHandle: original.agentTerminalHandle };
  f.runtime.rows.push(followUp);
  const dispatches = new Map([[followUp.dispatchId, { id: followUp.dispatchId, taskId: followUp.taskId,
    runId: 'run-test', assigneeHandle: original.agentTerminalHandle, followUpOf: original.dispatchId }]]);
  f.runtime.dispatch = id => {
    assert.equal(fs.existsSync(path.join(process.env.EDICT_HOME, 'workflow.lock')), false);
    if (!dispatches.has(id)) throw new Error('dispatch unavailable');
    return dispatches.get(id);
  };
  return { ...f, started, original, followUp, dispatches };
}

for (const state of ['failed', 'abandoned']) {
  for (const terminal of ['dispatch', 'missing', 'conflict', 'wrong-run', 'wrong-task', 'running', 'no-link']) {
    test(`${state} null-terminal native row uses follow-up evidence with ${terminal} parent evidence`, t => {
      const f = failedFollowUpFixture(t, state);
      Object.assign(f.original, { workerState: state, agentTerminalHandle: null, terminalState: null, resource: null });
      f.dispatches.set(f.original.dispatchId, { id: f.original.dispatchId, runId: 'run-test',
        taskId: f.original.taskId, assigneeHandle: terminal === 'missing' ? null : terminal === 'conflict' ? 'other-terminal' : 'term-member' });
      if (terminal === 'wrong-run') f.dispatches.get(f.original.dispatchId).runId = 'other-run';
      if (terminal === 'wrong-task') f.dispatches.get(f.original.dispatchId).taskId = 'other-task';
      if (terminal === 'running') f.followUp.state = 'ready';
      if (terminal === 'no-link') delete f.dispatches.get(f.followUp.dispatchId).followUpOf;
      Object.assign(f.followUp, { workerState: f.followUp.state, stage: 'settled', terminalState: 'released',
        projection: { liveness: { verdict: 'exited' } } });
      if (terminal === 'running') Object.assign(f.followUp, { terminalState: null, projection: null });
      f.root(); f.w.sync('run-test');
      assert.equal(f.w.run('run-test').operations[f.started.operation.id].state,
        ['dispatch', 'missing'].includes(terminal) ? 'settled' : 'accepted');
    });
  }
}

test('native follow-up settles when both rows and dispatches lack terminal handles', t => {
  const f = failedFollowUpFixture(t);
  f.original.agentTerminalHandle = f.followUp.agentTerminalHandle = null;
  f.dispatches.get(f.followUp.dispatchId).assigneeHandle = null;
  f.dispatches.set(f.original.dispatchId, { id: f.original.dispatchId, runId: 'run-test',
    taskId: f.original.taskId, assigneeHandle: null });
  f.root(); f.w.sync('run-test');
  assert.equal(f.w.run('run-test').operations[f.started.operation.id].state, 'settled');
});

for (const state of ['failed', 'abandoned']) {
  for (const ending of ['succeeded', 'exited', 'released']) {
    test(`${state} settles with native same-terminal follow-up ${ending} evidence`, t => {
      const f = failedFollowUpFixture(t, state);
      if (ending !== 'succeeded') f.followUp.state = 'failed';
      if (ending === 'exited') f.followUp.projection = { liveness: { verdict: 'exited' } };
      if (ending === 'released') f.followUp.terminalState = 'released';
      f.root(); f.w.sync('run-test');
      const op = f.w.run('run-test').operations[f.started.operation.id];
      assert.equal(op.state, 'settled');
      assert.equal(op.native.state, state);
      assert.deepEqual(op.settlementEvidence.followUpDispatchIds, [f.followUp.dispatchId]);
    });
  }
}

for (const missing of ['running', 'no-follow-up', 'unrelated', 'wrong-run', 'wrong-task', 'wrong-terminal', 'missing-terminal', 'query-failed']) {
  test(`failed dispatch retains claims when follow-up evidence is ${missing}`, t => {
    const f = failedFollowUpFixture(t), dispatch = f.dispatches.get(f.followUp.dispatchId);
    if (missing === 'running') f.followUp.state = 'ready';
    if (missing === 'no-follow-up') f.runtime.rows.pop();
    if (missing === 'unrelated') dispatch.followUpOf = 'unrelated-dispatch';
    if (missing === 'wrong-run') dispatch.runId = 'other-run';
    if (missing === 'wrong-task') dispatch.taskId = 'other-task';
    if (missing === 'wrong-terminal') dispatch.assigneeHandle = 'other-terminal';
    if (missing === 'missing-terminal') delete f.original.agentTerminalHandle;
    if (missing === 'query-failed') f.dispatches.clear();
    f.root(); f.w.sync('run-test');
    assert.equal(f.w.run('run-test').operations[f.started.operation.id].state, 'accepted');
    f.as(f.bingbu);
    assert.throws(() => f.w.message('run-test', f.started.member.id, 'W-001', 'Repair', undefined, 1), /仍在執行/);
  });
}

test('native follow-up settlement permits a continuation from the original supervisor', t => {
  const f = failedFollowUpFixture(t);
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.send = (runId, dispatchId, body) => {
    assert.equal(dispatchId, f.original.dispatchId);
    assert.equal(body, 'Repair within approved scope');
    return { dispatchId: 'next-follow-up', taskId: 'next-task', runId };
  };
  const sent = f.w.message('run-test', f.started.member.id, 'W-001', 'Repair within approved scope', undefined, 1);
  assert.equal(sent.state, 'delivered');
  const run = f.w.run('run-test');
  assert.equal(run.operations[f.started.operation.id].supersededBy, sent.id);
  assert.equal(run.members[f.started.member.id].dispatchId, 'next-follow-up');
  assert.equal(run.operations[sent.id].state, 'accepted');
});

for (const ending of ['ready', 'succeeded']) {
  test(`a later chained follow-up ${ending} controls settlement independently of row order`, t => {
    const f = failedFollowUpFixture(t);
    const child = { ...f.followUp, dispatchId: 'last-follow-up', taskId: 'last-task', state: ending };
    f.runtime.rows.unshift(child);
    f.dispatches.set(child.dispatchId, { id: child.dispatchId, taskId: child.taskId, runId: 'run-test',
      assigneeHandle: child.agentTerminalHandle, followUpOf: f.followUp.dispatchId });
    f.root(); f.w.sync('run-test');
    assert.equal(f.w.run('run-test').operations[f.started.operation.id].state, ending === 'ready' ? 'accepted' : 'settled');
  });
}

test('recovering a lost continuation applies replacement and message finalization exactly once', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  let sent=0;
  f.runtime.send = () => { sent++; f.runtime.rows.push({ dispatchId: 'recovered-new', state: 'ready' }); throw new Error('response lost'); };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair file', undefined, 1), /response lost/);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.operationKind === 'continuation');
  f.runtime.request = () => ({ state: 'pending', receipt: { accepted: { dispatchId: 'recovered-new', taskId: 'new-task' } } });
  f.runtime.dispatch = () => ({ id: 'recovered-new', taskId: 'new-task', runId: 'run-test' });
  f.w.recover('run-test', op.id);
  let run = f.w.run('run-test');
  assert.equal(run.operations[started.operation.id].supersededBy, op.id);
  assert.equal(run.messages.find(x => x.id === op.id).state, 'delivered');
  assert.equal(run.members[started.member.id].dispatchId, 'recovered-new');
  fs.writeFileSync(file, 'v2'); f.as(run.members[started.member.id]);
  const bundle = f.w.result('run-test', op.id, { files: [file] }).result;
  assert.equal(bundle.contributions.length, 1); assert.equal(bundle.contributions[0].operationId, op.id);
  f.as(f.bingbu); f.w.recover('run-test', op.id);
  f.runtime.request = () => ({ state: 'completed', receipt: { dispatchId: started.member.dispatchId, taskId: started.operation.taskId, runId: 'run-test' } });
  f.w.recover('run-test', started.operation.id);
  run = f.w.run('run-test');
  assert.equal(run.operations[started.operation.id].state, 'settled');
  assert.equal(run.members[started.member.id].dispatchId, 'recovered-new');
  assert.equal(sent, 1);
});

test('recovery never overwrites a receipt Run or trusts a cross-Run checkpoint', t => {
  const f = fixture(t);
  f.runtime.start = () => { throw new Error('lost'); };
  assert.throws(() => f.launch(), /lost/);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.position === 'executor');
  f.runtime.request = () => ({ state: 'completed', receipt: { dispatchId: 'd', taskId: 't', runId: 'other-run' } });
  assert.equal(f.w.recover('run-test', op.id).confirmed, false);
  assert.equal(f.w.run('run-test').operations[op.id].dispatchId, undefined);
  f.runtime.request = () => ({ state: 'pending', receipt: { accepted: { dispatchId: 'd', taskId: 't' } } });
  f.runtime.dispatch = () => ({ id: 'd', taskId: 't', runId: 'other-run' });
  assert.throws(() => f.w.recover('run-test', op.id), /checkpoint/);
});

test('owner forwarding settles the original request and preserves the replacement chain', t => {
  const f = fixture(t), started = f.launch();
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.send = () => { const error=new Error('owner required'); error.code='consumer_fenced'; throw error; };
  const first = f.w.message('run-test', started.member.id, 'W-001', 'Repair', undefined, 1);
  assert.equal(first.state, 'owner-required');
  f.runtime.send = () => ({ dispatchId: 'owner-new', taskId: 'owner-task', runId: 'run-test' });
  f.root(); const forwarded = f.w.forward('run-test', first.messageId);
  assert.equal(forwarded.state, 'delivered');
  const run = f.w.run('run-test');
  assert.equal(run.messages.find(x => x.id === first.messageId).state, 'delivered');
  assert.equal(run.operations[first.messageId].state, 'forwarded');
  assert.equal(run.operations[started.operation.id].supersededBy, forwarded.id);
});

test('a peer send refused as not-a-helper of a settled dispatch becomes owner-required and rebinds on forward', t => {
  const f = fixture(t), started = f.launch();
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  const refusal = { ok: false, error: { code: 'task_not_found', message: `Dispatch ${started.member.dispatchId} is not a helper of Dispatch peer, so only the coordinator or the worker that started it can give it more work. No effects were applied.`, data: { effectsApplied: false } } };
  f.runtime.send = () => { const error = new Error('refused'); error.code = 'task_not_found'; error.receipt = refusal; throw error; };
  const first = f.w.message('run-test', started.member.id, 'W-001', 'Repair', undefined, 1);
  assert.equal(first.state, 'owner-required');
  assert.equal(f.w.run('run-test').operations[first.messageId].rawReceipt.error.code, 'task_not_found');
  // No relay has run, so the coordinator is told directly; with a live relay heartbeat nobody is notified.
  assert.equal(first.relay.alive, false);
  assert.equal(first.notice.delivered, true);
  assert.match(f.runtime.calls.at(-1).remind, new RegExp(`頭領訊息待轉送.*${first.messageId}.*自動啟動 relay`, 's'));
  beat('run-test', 30);
  const second = f.w.message('run-test', started.member.id, 'W-001', 'Repair again', undefined, 1);
  assert.equal(second.relay.alive, true);
  assert.equal(second.notice, undefined);
  f.runtime.send = () => ({ dispatchId: 'owner-new', taskId: 'owner-task', runId: 'run-test' });
  f.root(); const forwarded = f.w.forward('run-test', first.messageId);
  assert.equal(forwarded.state, 'delivered');
  const run = f.w.run('run-test'), member = run.members[started.member.id];
  assert.equal(member.dispatchId, 'owner-new');
  assert.ok(member.dispatches.includes('owner-new'));
  assert.equal(run.operations[first.messageId].state, 'forwarded');
});

test('relay status tells a running relay apart from a late one and ignores late records from another host', t => {
  fixture(t);
  const file = path.join(process.env.EDICT_HOME, 'relay', 'run-test.json'), old = Date.now() - 3_600_000;
  assert.deepEqual([relayStatus('run-test').alive, relayStatus('run-test').running], [false, false]);
  beat('run-test', 30);
  assert.deepEqual([relayStatus('run-test').alive, relayStatus('run-test').running], [true, true]);
  beat('run-test', 30, { now: old });
  assert.deepEqual([relayStatus('run-test').alive, relayStatus('run-test').running], [false, true], 'a live process with late rounds still blocks a second relay');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, host: 'other-host', at: new Date(old).toISOString(), interval: 30, once: false }));
  assert.equal(relayStatus('run-test').running, false);
});

test('a continuation delivered to an executor\'s open follow-up rebinds the member from the delivery target', t => {
  const f = fixture(t), started = f.launch();
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.dispatch = id => ({ id, taskId: 'follow-task', runId: 'run-test' });
  f.runtime.send = () => ({ message: { id: 'msg-follow', run_id: 'run-test', to_handle: 'dispatch:follow-up' } });
  const sent = f.w.message('run-test', started.member.id, 'W-001', 'Repair the report', undefined, 1);
  const run = f.w.run('run-test'), member = run.members[started.member.id];
  assert.equal(member.dispatchId, 'follow-up');
  assert.ok(member.dispatches.includes('follow-up'));
  assert.equal(run.operations[sent.id].state, 'accepted');
  assert.equal(run.operations[sent.id].taskId, 'follow-task');
});

test('a message-only delivery to another Run or an unresolvable dispatch stays unknown', t => {
  const f = fixture(t), started = f.launch();
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.dispatch = () => { throw new Error('unverified'); };
  f.runtime.send = (runId, dispatchId, body) => { f.runtime.calls.push({ dispatchId, body }); return { message: { id: 'msg-follow', run_id: 'run-test', to_handle: 'dispatch:follow-up' } }; };
  const sent = f.w.message('run-test', started.member.id, 'W-001', 'Repair the report', undefined, 1);
  let run = f.w.run('run-test');
  assert.equal(run.operations[sent.id].state, 'unknown');
  assert.equal(run.members[started.member.id].dispatchId, started.member.dispatchId);
  // Once the Dispatch can be verified, recover re-finalizes the stored receipt without resending.
  f.runtime.dispatch = id => ({ id, taskId: 'follow-task', runId: 'run-test' });
  f.runtime.request = () => ({ state: 'absent' });
  const recovered = f.w.recover('run-test', sent.id);
  run = f.w.run('run-test');
  assert.equal(recovered.confirmed, true);
  assert.equal(run.members[started.member.id].dispatchId, 'follow-up');
  assert.equal(run.operations[sent.id].state, 'accepted');
  assert.equal(f.runtime.calls.filter(x => x.body === 'Repair the report').length, 1);
});

test('a plain task_not_found without the helper refusal stays unknown', t => {
  const f = fixture(t), started = f.launch();
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.send = () => { const error = new Error('missing'); error.code = 'task_not_found'; error.receipt = { ok: false, error: { code: 'task_not_found', message: 'Task missing', data: { effectsApplied: false } } }; throw error; };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair', undefined, 1), /missing/);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.operationKind === 'continuation');
  assert.equal(op.state, 'unknown');
});

test('a proven no-effect refusal can be explicitly replaced but unknown work cannot', t => {
  const f = fixture(t), start=f.runtime.start.bind(f.runtime);
  f.runtime.start = () => { const error = new Error('native refused without effects'); error.receipt={ok:false,error:{data:{effectsApplied:false}}}; throw error; };
  assert.throws(() => f.launch(), /native refused/);
  const old = Object.values(f.w.run('run-test').operations).findLast(x => x.position === 'executor');
  assert.equal(old.state, 'refused');
  f.runtime.start = start;
  const next = f.launch('W-001', { replaces: old.id });
  assert.equal(f.w.run('run-test').operations[old.id].supersededBy, next.operation.id);
  const file=path.join(f.project,'src/result.txt'); fs.writeFileSync(file,'replacement'); f.as(next.member);
  const result=f.w.result('run-test',next.operation.id,{files:[file]}).result;
  f.runtime.rows.find(x=>x.dispatchId===next.member.dispatchId).state='succeeded'; f.root(); f.w.sync('run-test'); f.as(f.xingbu);
  f.w.review('run-test','W-001',{generation:1,kind:'artifact-acceptance',digest:result.digest,verdict:'approved',evidence:[f.proof]});
});

function failedAttempt(f) {
  const old = f.launch();
  const file = path.join(f.project, 'src/attempt-1.txt'); fs.writeFileSync(file, 'failed self-review'); f.as(old.member);
  f.w.result('run-test', old.operation.id, { files: [file] });
  Object.assign(f.runtime.rows.find(x => x.dispatchId === old.member.dispatchId), { state: 'failed', terminalState: 'released' }); f.root(); f.w.sync('run-test');
  return { old, file };
}

test('a settled failed implementation attempt blocks acceptance until a retry explicitly replaces it', t => {
  const f = fixture(t), { old } = failedAttempt(f);
  let item = f.w.show('run-test').items.find(x => x.id === 'W-001');
  assert.equal(item.status, 'Blocked');
  assert.equal(item.blockers[0].kind, 'undelivered-attempts');
  assert.match(f.w.taijian('run-test').body, /W-001.*無法驗收.*replaces/);
  f.as(f.bingbu);
  const next = f.launch('W-001', { replaces: old.operation.id });
  assert.equal(f.w.run('run-test').operations[old.operation.id].supersededBy, next.operation.id);
  assert.equal(f.w.run('run-test').items['W-001'].result, null, 'the failed attempt leaves the deliverable');
  const file = path.join(f.project, 'src/attempt-2.txt'); fs.writeFileSync(file, 'passed'); f.as(next.member);
  const result = f.w.result('run-test', next.operation.id, { files: [file] }).result;
  assert.deepEqual(result.files.map(x => path.basename(x.file)), ['attempt-2.txt']);
  f.runtime.rows.find(x => x.dispatchId === next.member.dispatchId).state = 'succeeded'; f.root(); f.w.sync('run-test');
  assert.equal(f.w.show('run-test').items.find(x => x.id === 'W-001').status, 'Review');
  f.as(f.xingbu);
  f.w.review('run-test', 'W-001', { generation: 1, kind: 'artifact-acceptance', digest: result.digest, verdict: 'approved', evidence: [f.proof] });
});

test('an interrupted attempt replaced by a new delegation is no longer revived', t => {
  const f = fixture(t), old = f.launch();
  Object.assign(f.runtime.rows.find(x => x.dispatchId === old.member.dispatchId), { state: 'failed', terminalState: 'released' }); f.root(); f.w.sync('run-test');
  assert.deepEqual(f.w.interrupted('run-test').map(x => x.memberId), [old.member.id]);
  f.as(f.bingbu); f.launch('W-001', { replaces: old.operation.id }); f.root();
  assert.deepEqual(f.w.interrupted('run-test'), []);
});

test('a retry must cover the failed attempt writes, and an attempt cannot be replaced twice', t => {
  const f = fixture(t), { old } = failedAttempt(f);
  f.as(f.bingbu);
  assert.throws(() => f.launch('W-001', { writes: ['src/other'], replaces: old.operation.id }), /涵蓋原 writes/);
  f.launch('W-001', { replaces: old.operation.id });
  assert.throws(() => f.launch('W-001', { replaces: old.operation.id }), /同世代的操作/);
});

test('the board detects a same-size rewrite with the original old modification time', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src/shared.txt');
  const write = value => { fs.writeFileSync(file, value); fs.utimesSync(file, 1000000000, 1000000000); };
  write('first');
  f.as(started.member);
  f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  const status = () => f.w.show('run-test').items.find(x => x.id === 'W-001').status;
  assert.equal(status(), 'Review');
  write('other');
  const boardStatus = options => workflowBoard(f.w.session, 'run-test', options)[0].items.find(x => x.id === 'W-001').status;
  assert.equal(boardStatus({ brief: true }), 'Review');
  assert.equal(boardStatus(), 'Blocked');
  assert.equal(status(), 'Blocked');
  write('first');
  assert.equal(status(), 'Review');
});

test('a delivered file changed afterwards blocks acceptance and names the item that rewrote it', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src/shared.txt'); fs.writeFileSync(file, 'first'); f.as(started.member);
  f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded'; f.root(); f.w.sync('run-test');
  assert.equal(f.w.show('run-test').items.find(x => x.id === 'W-001').status, 'Review');
  f.root(); f.add('W-002'); f.as(f.zhongshu); const plan = f.plan('W-002'); f.as(f.menxia); f.approve(plan.digest, 'W-002');
  f.as(f.shangshu); f.head('bingbu', 'W-002'); f.as(f.bingbu);
  const other = f.launch('W-002');
  assert.deepEqual(other.overwrites.map(x => x.work), ['W-001'], 'the head is told the delegation can rewrite an unaccepted delivery');
  fs.writeFileSync(file, 'second'); const later = new Date(Date.now() + 60_000); fs.utimesSync(file, later, later); f.as(other.member);
  f.w.result('run-test', other.operation.id, { files: [file] });
  f.root();
  const item = f.w.show('run-test').items.find(x => x.id === 'W-001');
  assert.equal(item.status, 'Blocked');
  assert.deepEqual(item.blockers[0].by, ['W-002']);
  assert.match(item.blockedReason, /被改過.*W-002/);
});

test('verification cannot replace a refused implementation obligation', t => {
  const f = fixture(t);
  f.runtime.start = () => { const error=new Error('no effects'); error.receipt={ok:false,error:{data:{effectsApplied:false}}}; throw error; };
  assert.throws(() => f.launch('W-001', { writes: [], reads: [] }), /no effects/);
  const op=Object.values(f.w.run('run-test').operations).findLast(x=>x.position==='executor');
  assert.equal(op.phase,'implementation');
  assert.throws(()=>f.launch('W-001',{writes:[],reads:[],phase:'verification',replaces:op.id}),/同階段/);
  assert.equal(f.w.run('run-test').operations[op.id].supersededBy,undefined);
});

test('an explicitly authorized Xingbu implementation retains its writes and cannot self-accept', t => {
  const f=fixture(t); f.as(f.xingbu);
  const fixed=f.w.launch('run-test','xingbu','executor','W-001',{generation:1,phase:'implementation',writes:['src/fix.txt'],reads:[],spec:'Fix the assigned scope'});
  assert.deepEqual(fixed.operation.writes,['src/fix.txt']);
  const file=path.join(f.project,'src/fix.txt'); fs.writeFileSync(file,'fixed'); f.as(fixed.member);
  const result=f.w.result('run-test',fixed.operation.id,{files:[file]}).result;
  f.runtime.rows.find(x=>x.dispatchId===fixed.member.dispatchId).state='succeeded'; f.root(); f.w.sync('run-test'); f.as(fixed.member);
  assert.throws(()=>f.w.review('run-test','W-001',{generation:1,kind:'artifact-acceptance',digest:result.digest,verdict:'approved',evidence:[f.proof]}),/獨立性/);
});

test('dependency cycles are rejected without replacing the current plan', t => {
  const f=fixture(t); f.root(); f.add('W-002'); f.as(f.zhongshu);
  f.w.plan('run-test','W-001',{generation:1,description:'A after B',reads:['src'],writes:['src'],dependencies:['W-002']});
  assert.throws(()=>f.w.plan('run-test','W-002',{generation:1,description:'B after A',reads:['src'],writes:['src'],dependencies:['W-001']}),/相依成環/);
  assert.equal(f.w.run('run-test').items['W-002'].plan,null);
});

test('named tool resources do not inherit filesystem prefix authorization', t => {
  const f=fixture(t); f.root();
  f.w.add('run-test',{id:'W-002',title:'Browser scope',requirement:'Use only named browser',reads:[],writes:[],resources:['browser'],acceptance:['one browser']});
  f.as(f.zhongshu);
  assert.throws(()=>f.w.plan('run-test','W-002',{generation:1,description:'Widen named resource',reads:[],writes:[],resources:['browser/other']}),/超出需求授權/);
});

test('a worker knowing the coordinator session cannot change session-wide authority or open a Run', t => {
  const f=fixture(t); f.as(f.bingbu);
  assert.throws(()=>assertWorkflowOwner('codex:workflow',f.runtime),/只有此 Run 原協調者/);
  assert.throws(()=>setWorkflowEnabled('codex:workflow',false,f.runtime),/只有此 Run 原協調者/);
  assert.throws(()=>f.w.open('Unauthorised new goal'),/只有此 Run 原協調者/);
  assert.equal(f.w.run('run-test').enabled,true);
});

test('Windows lock creation retries a transient denial but preserves permanent EPERM', {skip:process.platform !== 'win32'}, t => {
  const f=fixture(t); f.root();
  const exited=spawnSync(process.execPath,['-e','']);
  assert.equal(exited.status,0);
  const lock=path.join(process.env.EDICT_HOME,'workflow.lock');
  fs.writeFileSync(lock,JSON.stringify({pid:exited.pid,host:os.hostname()}));
  const open=fs.openSync, denial=Object.assign(new Error('sharing violation'),{code:'EPERM'});
  let attempts=0, denied=false;
  t.mock.method(fs,'openSync',function(file,flags,...rest) {
    if(flags==='wx' && ((file===lock+'.recovery' && ++attempts===1) || (file===lock && denied))) throw denial;
    return open.call(this,file,flags,...rest);
  });
  f.add('W-002');
  assert.equal(attempts,2);
  denied=true;
  assert.throws(()=>f.add('W-003'),e=>e===denial);
  assert.ok(!f.w.run('run-test').items['W-003']);
});

test('two dead-lock recoverers cannot remove a newly acquired live lock', async t => {
  const f=fixture(t), exited=spawnSync(process.execPath,['-e','']);
  assert.equal(exited.status,0);
  const lock=path.join(process.env.EDICT_HOME,'workflow.lock');
  fs.writeFileSync(lock,JSON.stringify({pid:exited.pid,host:os.hostname()}));
  const shared=new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT*4);
  const code=String.raw`
    const {workerData,parentPort}=require('node:worker_threads');
    const fs=require('node:fs'),path=require('node:path');
    const flags=new Int32Array(workerData.shared),read=fs.readFileSync,unlink=fs.unlinkSync;
    process.env.EDICT_HOME=workerData.home;
    function wait(index){if(Atomics.load(flags,index)===0&&Atomics.wait(flags,index,0,5000)==='timed-out')throw Error('barrier '+index);}
    let captured=false;
    fs.readFileSync=function(file,...rest){
      const text=read.call(this,file,...rest);
      if(workerData.name==='B'&&String(file)===workerData.lock){
        if(!captured&&String(text).includes(String(workerData.deadPid))){captured=true;Atomics.store(flags,0,1);Atomics.notify(flags,0);wait(1);}
        else if(captured){Atomics.store(flags,2,1);Atomics.notify(flags,2);}
      }
      if(workerData.name==='A'&&String(file)===path.join(workerData.home,'workflow.json')){Atomics.store(flags,1,1);Atomics.notify(flags,1);wait(2);}
      return text;
    };
    fs.unlinkSync=function(file,...rest){
      if(workerData.name==='A'&&String(file)===workerData.lock){Atomics.store(flags,1,2);Atomics.notify(flags,1);}
      if(workerData.name==='B'&&String(file)===workerData.lock&&Atomics.load(flags,1)===1){
        try{const owner=JSON.parse(read.call(fs,file,'utf8'));if(owner.pid===process.pid)Atomics.store(flags,3,1);}catch{}
        Atomics.store(flags,2,1);Atomics.notify(flags,2);
      }
      return unlink.call(this,file,...rest);
    };
    (async()=>{
      if(workerData.name==='A')wait(0);
      const {Workflow}=await import(workerData.module);
      const w=new Workflow('codex:workflow',{identity:()=>({owner:true})});
      w.add('run-test',{id:'lock-'+workerData.name,title:'lock test',requirement:'preserve both writes',reads:[],writes:[],acceptance:['atomic']});
      parentPort.postMessage('done');
    })().catch(e=>{console.error(e);process.exitCode=1;});
  `;
  const run=name=>new Promise((resolve,reject)=>{
    const worker=new Worker(code,{eval:true,workerData:{name,shared,home:process.env.EDICT_HOME,lock,deadPid:exited.pid,module:new URL('../src/workflow.mjs',import.meta.url).href}});
    worker.once('error',reject);worker.once('exit',code=>code===0?resolve():reject(Error('lock worker exit '+code)));
  });
  await Promise.all([run('A'),run('B')]);
  assert.equal(Atomics.load(new Int32Array(shared),3),0);
  const items=f.w.run('run-test').items;
  assert.ok(items['lock-A']);assert.ok(items['lock-B']);
});

test('a child worktree result is checked against its native confirmed root', t => {
  const f=fixture(t),child=path.join(f.dir,'child'); fs.mkdirSync(path.join(child,'src'),{recursive:true});
  f.runtime.worktreeRoot=()=>child;
  const started=f.launch('W-001',{worktree:'new-child',reads:[],writes:['src']});
  assert.equal(started.operation.root,child);
  const file=path.join(child,'src/result.txt');fs.writeFileSync(file,'child output');f.as(started.member);
  assert.equal(f.w.result('run-test',started.operation.id,{files:[file]}).archivedOnly,false);
  const wrong=path.join(f.project,'src/wrong.txt');fs.writeFileSync(wrong,'other worktree');
  assert.throws(()=>f.w.result('run-test',started.operation.id,{files:[wrong]}),/不在委派寫入範圍/);
});

test('settled operations drop their expanded geometry; continuations recompute claims from declared ranges', t => {
  const f = fixture(t), started = f.launch('W-001', { reads: ['src'], writes: ['src/a.txt'] });
  const stored = () => JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME, 'workflow.json'), 'utf8')).runs['run-test'].operations[started.operation.id];
  assert.ok(stored().physicalReads.ranges.length > 0);
  assert.ok(stored().physicalWrites.ranges.length > 0);
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  assert.equal(stored().state, 'settled');
  assert.equal(stored().physicalReads, undefined);
  assert.equal(stored().physicalWrites, undefined);
  assert.deepEqual(stored().reads, ['src']);
  f.as(f.bingbu); const other = f.launch('W-001', { reads: ['src/a.txt'], writes: ['src/a.txt'] });
  assert.equal(other.confirmed, true);
  const calls = f.runtime.calls.length;
  f.as(f.bingbu);
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Fix same file', undefined, 1), /範圍衝突/);
  assert.throws(() => f.w.replace('run-test', started.member.id, { spec: 'Continue', generation: 1 }), /範圍衝突/);
  assert.equal(f.runtime.calls.length, calls);
  f.runtime.rows.find(x => x.dispatchId === other.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  const replaced = f.w.replace('run-test', started.member.id, { spec: 'Continue', generation: 1 });
  assert.equal(replaced.confirmed, true);
  assert.ok(f.w.run('run-test').operations[replaced.operation.id].physicalWrites.ranges.length > 0);
});

test('an outstanding operation without stored geometry is re-expanded before claims', t => {
  const f = fixture(t), started = f.launch('W-001', { reads: ['src'], writes: ['src/a.txt'] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  const stored = () => JSON.parse(fs.readFileSync(path.join(process.env.EDICT_HOME, 'workflow.json'), 'utf8')).runs['run-test'].operations[started.operation.id];
  assert.equal(stored().state, 'settled');
  f.w.recordReceipt('run-test', started.operation.id, { bogus: true });
  assert.equal(stored().state, 'unknown');
  assert.equal(stored().physicalReads, undefined);
  f.as(f.bingbu);
  assert.throws(() => f.launch('W-001', { reads: ['src/a.txt'], writes: ['src/a.txt'] }), /範圍衝突/);
});

test('taijian reminders are root-only, persisted and visible in work show', t => {
  const f = fixture(t);
  f.as(f.bingbu);
  assert.throws(() => f.w.remindAdd('run-test', 'Check the deadline'), /只有目前協調此 Run 的對話/);
  f.root();
  const added = f.w.remindAdd('run-test', 'Check the deadline');
  assert.deepEqual(f.w.show('run-test').reminders.map(x => x.text), ['Check the deadline']);
  assert.throws(() => f.w.remindRemove('run-test', 'missing'), /找不到此提醒/);
  f.w.remindRemove('run-test', added.id);
  assert.deepEqual(f.w.run('run-test').reminders, []);
  assert.deepEqual(f.w.run('run-test').history.filter(x => x.action.startsWith('reminder-')).map(x => x.action), ['reminder-add', 'reminder-remove']);
});

test('taijian checks every interval and writes to the root only when the same matter is still waiting at the next check', t => {
  const f = relayFixture(t), check = () => f.w.remind('run-test', { interval: 0 });
  f.root();
  f.w.remindAdd('run-test', 'Keep the VFX rules');
  // First seen: the owner-required message may still be forwarded, so nothing is sent.
  assert.equal(check(), null);
  const sent = check();
  assert.match(sent.body, /卡住（上次檢查至今沒有進展）：\n- 訊息 .* 需要原對話轉送.*（已 \d+ 分鐘）/);
  assert.match(sent.body, /額外提醒：\n- Keep the VFX rules/);
  // The same stuck matter is not sent again.
  assert.equal(check(), null);
  f.w.dismiss('run-test', f.first.messageId, 'not needed');
  f.w.control('run-test', 'cancel', 'W-001');
  assert.equal(check(), null);
  assert.equal(check(), null);
  const log = f.w.checks('run-test');
  assert.deepEqual(log.map(x => [x.result, x.sent]), [['quiet', false], ['stuck', true], ['stuck', false], ['quiet', false], ['quiet', false]]);
  assert.equal(f.runtime.calls.filter(x => /^太監提醒/.test(x.remind || '')).length, 1);
  const board = renderBoard(workflowBoard(f.w.session, 'run-test'));
  assert.match(board, /太監：剛剛檢查：沒有卡住的事｜上次寄信 剛剛/);
  f.as(f.zhongshu);
  assert.throws(() => f.w.checks('run-test'), /只有原對話 owner/);
});

test('taijian ignores updates in another Run when checking idle work', t => {
  const f = fixture(t);
  f.root();
  f.runtime.rows.forEach(x => { x.state = 'succeeded'; });
  f.w.sync('run-test');
  f.runtime.open = () => 'run-other';
  f.w.open('Independent work');
  const check = () => f.w.remind('run-test', { interval: 0 });
  assert.equal(check(), null);
  f.w.remindAdd('run-other', 'Other change');
  assert.equal(check().stuck[0].key, 'idle');
  f.w.remindAdd('run-other', 'Another change');
  assert.equal(check(), null);
  assert.equal(f.w.checks('run-test', 1)[0].result, 'stuck');
});

test('taijian retries failed mail after restart and stops on success', t => {
  const f = relayFixture(t), calls = [];
  const check = () => new Workflow(f.w.session, f.runtime).remind('run-test', { interval: 0 });
  f.runtime.remind = (...args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error('temporary');
    return { messageId: 'ok' };
  };
  assert.equal(check(), null);
  assert.equal(check().delivery.delivered, false);
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /未送達，若仍卡住/);
  assert.equal(f.w.remind('run-test', { interval: 30 }), null);
  assert.equal(check().delivery.delivered, true);
  assert.equal(check(), null);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(f.w.run('run-test').taijian.retry, undefined);
});

test('taijian drops failed mail when the matter is resolved before retry', t => {
  const f = relayFixture(t), check = () => f.w.remind('run-test', { interval: 0 });
  let calls = 0;
  f.runtime.remind = () => { calls++; throw new Error('temporary'); };
  assert.equal(check(), null);
  assert.equal(check().delivery.delivered, false);
  f.w.dismiss('run-test', f.first.messageId, 'resolved');
  assert.equal(check(), null);
  assert.equal(calls, 1);
});

test('taijian caps failed mail at three attempts', t => {
  const f = relayFixture(t), check = () => f.w.remind('run-test', { interval: 0 });
  let calls = 0;
  f.runtime.remind = () => { calls++; throw new Error('offline'); };
  assert.equal(check(), null);
  for (let n = 0; n < 3; n++) assert.equal(check().delivery.delivered, false);
  assert.equal(check(), null);
  assert.equal(check(), null);
  assert.equal(calls, 3);
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /未送達，已達重試上限/);
  f.w.dismiss('run-test', f.first.messageId, 'resolved');
  assert.equal(check(), null);
  assert.equal(f.w.checks('run-test', 1)[0].result, 'quiet');
});

test('open items with nothing in flight and no change since the last check count as stuck', t => {
  const f = fixture(t), check = () => f.w.remind('run-test', { interval: 0 });
  f.runtime.rows.forEach(x => { x.state = 'succeeded'; });
  f.root(); f.w.sync('run-test');
  assert.equal(check(), null);
  assert.match(check().body, /沒有執行中的工作也沒有待處理事項，但仍有未完成項目/);
  assert.equal(check(), null);
  // Any state change is progress.
  f.add('W-002');
  assert.equal(check(), null);
  assert.equal(f.w.checks('run-test').at(-1).result, 'quiet');
});

test('withdraw pending questions without answering, cancelling work or authorizing Git', t => {
  const f=fixture(t), id='run-test';
  f.root();
  for (const title of ['Git','Obsolete','Keep']) askReview(f.w, id,title);
  f.w.mutate(id,run=>{
    run.userQuestion.gitJob={source:'W-001'};
    run.items['W-001'].gitLinks=[{question:1}];
  });
  const initial=f.w.show(id).items[0].status;
  f.root();
  const request = {number:1,revision:f.w.run(id).userQuestion.revision,requestWithdrawal:true,reason:'Obsolete'};
  const event=f.w.reviewFeedback(id,null,request);
  assert.ok(f.w.notifyFeedback(id,null,event));
  assert.match(f.runtime.calls.at(-1).remind,/要求撤回，尚未撤題/);
  assert.equal(f.w.run(id).userQuestion.number,1);
  assert.equal(f.w.run(id).userQuestion.withdrawalRequest.reason,'Obsolete');
  assert.match(briefOf(workflowBoard(f.w.session,id)[0]).questionLabel,/待答 2 題，待太子處理撤回 1 題/);
  assert.throws(()=>f.w.reviewFeedback(id,null,request),/已要求撤回/);
  assert.throws(()=>f.w.remindAnswer(id,'A1: 甲'),/等待太子/);
  f.w.reviewReply(id,'Q1','Still relevant',{keepQuestion:true});
  assert.equal(f.w.run(id).userQuestion.keepReason,'Still relevant');
  assert.throws(()=>f.w.reviewFeedback(id,null,request),/變更/);
  f.w.reviewFeedback(id,null,{...request,revision:f.w.run(id).userQuestion.revision});
  f.as(f.zhongshu);
  assert.throws(()=>f.w.remindWithdraw(id,'Q1','Rejected'),/只有太子/);
  f.root();
  assert.throws(()=>f.w.remindWithdraw(id,'Q1',' '),/reason/);
  assert.equal(f.w.remindWithdraw(id,'Q2','Superseded').left,2);
  assert.equal(f.w.remindWithdraw(id,'Q1','Rejected').left,1);
  const run=f.w.run(id);
  assert.equal(run.userQuestion.number,3);
  assert.deepEqual(run.answeredQuestions,[]);
  assert.equal(run.reviewArchive.at(-1).reason,'Rejected');
  assert.deepEqual(run.items['W-001'].gitLinks,[{question:1,withdrawn:true}]);
  const items=f.w.show(id).items;
  assert.equal(items.length,1);
  assert.equal(items[0].status,initial);
  assert.match(items[0].gitStatus,/未授權提交/);
  assert.throws(()=>f.w.remindAnswer(id,'A1: 甲'));
  assert.throws(()=>f.w.remindWithdraw(id,'Q1','again'));
  assert.equal(askReview(f.w, id,'Next').userQuestion.number,4);
});

test('a numbered answer preserves multiline notes without answering another question', t => {
  const f = fixture(t), id = 'run-test';
  f.root();
  askReview(f.w, id, '第一題');
  askReview(f.w, id, '第二題');
  const before = f.w.run(id);
  for (const invalid of ['A2:\n  ', 'A2: 乙\r\n1. 補充\r\na1：甲']) {
    assert.throws(() => f.w.remindAnswer(id, invalid), /每則訊息只答一題/);
  }
  assert.deepEqual(f.w.run(id), before);
  const answer = '乙\n1. OK\n2. 補測小螢幕\n3. 保留原本的按鈕';
  const quote = 'A2: ' + answer;
  const result = f.w.remindAnswer(id, quote);
  assert.equal(result.answer, answer);
  assert.equal(result.next.number, 1);
  const run = f.w.run(id);
  assert.equal(run.answeredQuestions[0].userQuote, quote);
  assert.equal(run.history.at(-1).userQuote, quote);
  assert.equal(f.w.remindAnswer(id, 'a1：\r\n甲\r\n\r\n  保留縮排').answer, '甲\r\n\r\n  保留縮排');
});

test('pending questions page by three and accept any number without renumbering', t => {
  const f = relayFixture(t);
  f.root();
  for (let n = 1; n <= 7; n++) askReview(f.w, 'run-test', '題目' + n, null, n === 3 ? ['W-001'] : []);
  const board = () => workflowBoard(f.w.session, 'run-test')[0];
  const page = n => briefOf(board(), Date.now(), n);
  assert.deepEqual(page().questionLines, ['Q1 題目1', 'Q2 題目2', 'Q3 題目3']);
  assert.deepEqual(page(2).questionLines, ['Q4 題目4', 'Q5 題目5', 'Q6 題目6']);
  assert.deepEqual(page(3).questionLines, ['Q7 題目7']);
  const text = renderBoard([board()], { page: 2 });
  assert.match(text, /第 2\/3 頁.*\nQ4 題目4\nQ5 題目5\nQ6 題目6/);
  assert.doesNotMatch(text, /題目[1237]/);
  const result = f.w.remindAnswer('run-test', 'a3： 甲');
  assert.deepEqual([result.number, result.blocks, result.next.number, result.left], [3, ['W-001'], 1, 6]);
  assert.deepEqual(page().questionLines, ['Q1 題目1', 'Q2 題目2', 'Q4 題目4']);
  assert.equal(page(3).questionPage, 2);
  for (const invalid of ['A3: 重複', 'A8: 未登記', 'A1: 甲 A2: 乙']) {
    assert.throws(() => f.w.remindAnswer('run-test', invalid), /尚未回答/);
  }
  f.w.remindAnswer('run-test', 'A6: 乙');
  assert.equal(f.w.remindReopen('run-test').userQuestion.number, 6);
  assert.deepEqual(page(2).questionLines, ['Q5 題目5', 'Q6 題目6', 'Q7 題目7']);
  f.w.remindReopen('run-test');
  assert.deepEqual(page().questionLines, ['Q1 題目1', 'Q2 題目2', 'Q3 題目3']);
});

test('while the user rests taijian sends nothing; an open question holds back only the items it blocks', t => {
  const f = relayFixture(t), check = () => f.w.remind('run-test', { interval: 0 });
  f.root();
  assert.equal(f.w.remindRest('run-test', true).released, undefined);
  assert.equal(check(), null); assert.equal(check(), null);
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /使用者休息中（剛剛開始）/);
  assert.match(f.w.sync('run-test').resting.note, /例行進度.*不向使用者發訊息.*可交付成果.*remind back/);
  assert.deepEqual(f.w.remindRest('run-test', false), { resting: null, released: true, tellUser: '已解除休息模式，太監恢復提醒' });
  assert.equal(f.w.remindRest('run-test', false).released, undefined);
  assert.equal(f.w.sync('run-test').resting, null);
  assert.equal(check(), null);
  assert.ok(check());
  const plan = path.join(f.project, 'plan.md'); fs.writeFileSync(plan, 'A or B');
  assert.throws(() => askReview(f.w, 'run-test', 'A or B?', path.join(f.project, 'missing.md')), /找不到方案檔/);
  assert.throws(() => askReview(f.w, 'run-test', 'A or B?', plan, ['W-404']), /找不到工作項目 W-404/);
  askReview(f.w, 'run-test', 'A or B?', plan, ['W-001']);
  f.w.dismiss('run-test', f.first.messageId, 'not needed');
  f.runtime.rows.forEach(x => { x.state = 'succeeded'; }); f.w.sync('run-test');
  // Nothing runs and W-001 waits on the answer, so the idle Run is not chased.
  assert.equal(check(), null); assert.equal(check(), null); assert.equal(check(), null);
  assert.deepEqual(f.w.checks('run-test', 2).map(x => x.result), ['quiet', 'quiet']);
  assert.equal(f.w.taijian('run-test').inFlight, 0);
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /待使用者回答（Q1，請輸入 A1: 答案，待答 1 題，剛剛提出）：A or B\?/);
  const before = f.w.run('run-test');
  for (const invalid of ['好', '為什麼？', 'A2: B', 'A01: B', 'A1: ', 'A1: 甲\nA2: 乙', 'A1: 甲 A2: 乙',
    'A1: 甲，A2: 乙', 'A1: 甲。a2：乙', 'A1: 甲、A2: 乙', 'A1: 甲;A2: 乙']) {
    assert.throws(() => f.w.remindAnswer('run-test', invalid), /目前等待 Q1/);
  }
  assert.deepEqual(f.w.run('run-test'), before);
  const answered = f.w.remindAnswer('run-test', 'a1： B');
  assert.equal(answered.answer, 'B');
  assert.equal(f.w.run('run-test').userQuestion, null);
  assert.equal(f.w.run('run-test').history.findLast(x => x.action === 'user-answer').userQuote, 'a1： B');
  assert.throws(() => f.w.remindAnswer('run-test', 'B'), /沒有等待使用者回答的問題/);
  // A question that blocks nothing does not quiet the 太監: idle work is still chased while the user decides.
  askReview(f.w, 'run-test', '要不要改標題？');
  assert.equal(check(), null);
  assert.match(check().body, /沒有執行中的工作也沒有待處理事項，但仍有未完成項目/);
  f.w.remindAnswer('run-test', 'A2: 不用');
  // One question at a time: questions queue in order, and each answer brings up the next.
  assert.equal(askReview(f.w, 'run-test', '採用哪個：1) 續修 master 2) 退回 ed317ed').total, 1, 'options in one question are one question');
  f.w.remindAnswer('run-test', 'A3: 續修');
  assert.equal(askReview(f.w, 'run-test', '甲或乙？').total, 1);
  assert.deepEqual([askReview(f.w, 'run-test', '丙或丁？').position, askReview(f.w, 'run-test', '戊或己？').total], [2, 3]);
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /待答 3 題.*任選一題.*\nQ4 甲或乙？\nQ5 丙或丁？\nQ6 戊或己？/);
  const first = f.w.remindAnswer('run-test', 'A4: 甲');
  assert.deepEqual([first.question, first.next.question, first.left], ['甲或乙？', '丙或丁？', 2]);
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /待答 2 題.*\nQ5 丙或丁？\nQ6 戊或己？/);
  assert.equal(askReview(f.w, 'run-test', '庚或辛？').total, 4, 'a question asked while others wait joins the same set');
  // A message recorded as an answer that was not one: reopen puts the question back in front with its number.
  f.w.remindAnswer('run-test', 'A5: 丁');
  assert.deepEqual(f.w.remindReopen('run-test').voided, '丁');
  assert.match(renderBoard(workflowBoard(f.w.session, 'run-test')), /待答 3 題.*\nQ5 丙或丁？\nQ6 戊或己？\nQ7 庚或辛？/);
  assert.equal(f.w.run('run-test').history.findLast(x => x.action === 'user-answer-void').userQuote, 'A5: 丁');
  for (const answer of ['A5: 丙', 'A6: 戊', 'A7: 庚']) f.w.remindAnswer('run-test', answer);
  assert.equal(f.w.run('run-test').userQuestion, null);
  assert.equal(askReview(f.w, 'run-test', '新的一題？').position, 1, 'a new set starts at 1');
  assert.throws(() => f.w.remindReopen('run-test'), /沒有可撤回的回答/, 'a new set does not reopen the last set');
  assert.throws(() => f.w.remindAnswer('run-test', 'A1: 好'), /目前等待 Q8/);
  f.w.remindAnswer('run-test', 'A8: 好');
  f.as(f.zhongshu);
  assert.throws(() => f.w.remindRest('run-test', true), /只有目前協調此 Run 的對話/);
  assert.throws(() => askReview(f.w, 'run-test', 'x'), /只有目前協調此 Run 的對話/);
  assert.throws(() => f.w.remindReopen('run-test'), /只有目前協調此 Run 的對話/);
});

test('taijian stays quiet while the Run or every open item is paused, and reminds again after resume', t => {
  const f = relayFixture(t);
  f.root();
  f.w.control('run-test', 'pause');
  assert.equal(f.w.remind('run-test', { interval: 0 }), null);
  f.w.control('run-test', 'resume');
  f.w.control('run-test', 'pause', 'W-001');
  assert.equal(f.w.remind('run-test', { interval: 0 }), null);
  f.w.control('run-test', 'resume', 'W-001');
  assert.equal(f.w.remind('run-test', { interval: 0 }), null);
  assert.ok(f.w.remind('run-test', { interval: 0 }));
});

test('taijian lists the objective, items awaiting the root and extra reminders', t => {
  const f = relayFixture(t);
  f.w.remindAdd('run-test', 'Report to the user every hour');
  const reminder = f.w.taijian('run-test');
  assert.equal(reminder.objective, 'Test independent work');
  assert.deepEqual(reminder.items.map(x => [x.id, x.status]), [['W-001', 'WIP']]);
  assert.deepEqual(reminder.keys, [`owner:${f.first.messageId}`]);
  assert.match(reminder.findings[0], /有 1 項等待太子處理/);
  assert.match(reminder.body, /主軸：Test independent work/);
  assert.match(reminder.body, /需要原對話轉送/);
  assert.match(reminder.body, /額外提醒：\n- Report to the user every hour/);
  f.as(f.bingbu);
  assert.throws(() => f.w.taijian('run-test'), /只有原對話 owner/);
});

test('relay checks on its own cadence, sends a stuck matter and records the last send in the Run', async t => {
  const f = relayFixture(t), output = [];
  // The fixture's native send keeps refusing, so the message stays owner-required across rounds.
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 30, output: row => output.push(row) });
  // The first check only notes what waits; backdate it so the next round is due and finds the same matter.
  assert.equal(output.filter(x => x.type === 'reminder').length, 0);
  const logFile = path.join(process.env.EDICT_HOME, 'relay', 'run-test.taijian.jsonl');
  fs.writeFileSync(logFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(logFile, 'utf8')), at: new Date(Date.now() - 3_600_000).toISOString() }) + '\n');
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 30, output: row => output.push(row) });
  const reminders = output.filter(x => x.type === 'reminder');
  assert.equal(reminders.length, 1);
  assert.deepEqual(reminders[0].delivery, { delivered: true, messageId: 'reminder-test' });
  // The refused forward leaves an unknown operation, which is what the root must still recover.
  assert.match(reminders[0].keys.join(), /^unknown:/);
  const taijianCalls = () => f.runtime.calls.filter(x => /^太監提醒/.test(x.remind || ''));
  assert.equal(taijianCalls().length, 1);
  const last = f.w.run('run-test').taijian;
  assert.equal(last.at, reminders[0].at);
  assert.equal(last.delivered, true);
  // Not due yet: a second round, even in a new relay process, sends nothing.
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 30, output: row => output.push(row) });
  assert.equal(taijianCalls().length, 1);
  // The stored sequence matches the file at rest, so an unchanged Run is reported as such on the next reminder.
  assert.equal(f.w.taijian('run-test').sequence, last.sequence);
  f.runtime.remind = () => { throw Object.assign(new Error('orca unreachable'), { code: 'ECONNREFUSED' }); };
  const forced = f.w.remind('run-test', { force: true });
  assert.equal(forced.delivery.delivered, false);
  assert.match(forced.findings.join(String.fromCharCode(10)), /至今未處理/);
  assert.match(forced.findings.join(String.fromCharCode(10)), /沒有任何變化/);
  assert.equal(f.w.run('run-test').taijian.delivered, false);
});

test('status board renders stored state for the session without any native call', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(process.env.EDICT_HOME, 'workflow.json'), before = fs.readFileSync(file, 'utf8');
  // workflowBoard builds its own Workflow without a runtime, so any native call would throw.
  const [board] = workflowBoard('codex:workflow');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.ok(board.hierarchy[0].children.length > 0);
  assert.equal(board.runId, 'run-test');
  assert.equal(board.objective, 'Test independent work');
  const text = renderBoard([board]);
  assert.match(text, /太子：等待下屬回報（\d+ 個在途操作）/);
  for (const title of ['中書令', '侍中', '尚書僕射', '兵部尚書']) assert.match(text, new RegExp(title));
  assert.match(text, new RegExp(started.member.id.slice(0, 8)));
  assert.match(text, /\| W-001 \| W-001 \| WIP/);
  assert.deepEqual(workflowBoard('codex:workflow', 'run-test').map(x => x.runId), ['run-test']);
  assert.throws(() => workflowBoard('codex:workflow', 'run-other'), /Run 不屬於本對話/);
  assert.deepEqual(workflowBoard('codex:other'), []);
});

test('work show prints receipts as IDs and each message body once; --full prints the stored records', t => {
  // run_196d0722f532: the stored receipts repeated every message body and work show reached 67 MB.
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src', 'result.txt'); fs.writeFileSync(file, 'done');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.as(f.zhongshu); f.w.message('run-test', f.menxia.id, 'W-001', 'about W-001', undefined, 1);
  f.root();
  // What real Orca receipts carry: the message echo with its body, earlier receipts and the raw worker row.
  f.w.mutate('run-test', run => {
    const op = run.operations[started.operation.id];
    Object.assign(op, { receipt: { ...op.receipt, dispatchId: 'ctx-1', taskId: 'task-1', message: { id: 'm-1', body: 'x'.repeat(1000) }, launch: {} },
      receiptHistory: [{ body: 'x'.repeat(1000) }], rawReceipt: 'raw', native: { workerState: 'ready', projection: { stage: { detail: 'running' } }, raw: {} } });
  });
  const stored = f.w.run('run-test');
  for (const view of [f.w.show('run-test'), f.w.show('run-test', 'W-001')]) {
    for (const op of Object.values(view.operations)) {
      assert.ok(!('receiptHistory' in op) && !('rawReceipt' in op));
      if (op.receipt) assert.ok(Object.keys(op.receipt).every(k => ['messageId', 'dispatchId', 'taskId', 'error'].includes(k)));
      if (op.native) assert.deepEqual(Object.keys(op.native), ['state', 'stage']);
    }
    const sent = view.messages.find(x => x.body === 'about W-001');
    assert.equal(view.operations[sent.id]?.specInMessage, true);
    assert.equal(view.operations[sent.id]?.spec, undefined);
  }
  const compact = f.w.show('run-test').operations[started.operation.id];
  assert.deepEqual([compact.native, compact.receipt.dispatchId, compact.receipt.messageId], [{ state: 'ready', stage: 'running' }, 'ctx-1', 'm-1']);
  assert.equal(compact.result.files, 1);
  assert.deepEqual(f.w.show('run-test', 'W-001').operations[started.operation.id].result.files, stored.operations[started.operation.id].result.files);
  assert.deepEqual(f.w.show('run-test', undefined, { full: true }).operations, stored.operations);
});

test('work show --work narrows the view to one item and never widens a member scope', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  f.w.message('run-test', f.menxia.id, 'W-001', 'about W-001', undefined, 1);
  f.root(); f.add('W-002');
  const one = f.w.show('run-test', 'W-001');
  assert.deepEqual(one.messages.map(x => x.body), ['about W-001']);
  // W-002 has no operations, messages or decisions, so everything that belongs to W-001 must be dropped.
  const other = f.w.show('run-test', 'W-002');
  assert.deepEqual(other.items.map(x => x.id), ['W-002']);
  assert.deepEqual([other.messages.length, other.decisions.length, Object.keys(other.operations).length], [0, 0, 0]);
  assert.deepEqual(one.items.map(x => x.id), ['W-001']);
  assert.ok(Object.values(one.operations).every(x => x.work === 'W-001'));
  assert.ok(one.decisions.length > 0 && one.decisions.every(x => x.work === 'W-001'));
  assert.ok(one.messages.every(x => x.work === 'W-001'));
  assert.deepEqual(f.w.show('run-test').items.map(x => x.id), ['W-001', 'W-002']);
  assert.throws(() => f.w.show('run-test', 'W-404'), /工作項目不存在/);
  f.as(f.bingbu);
  assert.throws(() => f.w.show('run-test', 'W-002'), /不在呼叫者的範圍內/);
  assert.deepEqual(f.w.show('run-test', 'W-001').items.map(x => x.id), ['W-001']);
});

test('control reports every in-flight operation and notes that pause does not stop them', t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const paused = f.w.control('run-test', 'pause');
  assert.match(paused.note, /不會中止/);
  assert.ok(paused.inFlight.some(x => x.position === 'head'));
  assert.ok(paused.inFlight.some(x => x.operationId === started.operation.id && x.position === 'executor'));
  assert.ok(paused.inFlight.every(x => !('spec' in x) && !('physicalReads' in x)));
  assert.ok(paused.pending.every(x => x.position === 'executor'));
  assert.equal(f.w.control('run-test', 'resume').note, undefined);
});

test('the root can dismiss an owner-required message so relay and taijian stop listing it', async t => {
  const f = relayFixture(t), id = f.first.messageId;
  f.as(f.zhongshu);
  assert.throws(() => f.w.dismiss('run-test', id, 'not the root'), /只有目前協調此 Run 的對話/);
  f.root();
  assert.ok(f.w.taijian('run-test').keys.includes(`owner:${id}`));
  assert.throws(() => f.w.dismiss('run-test', id, ' '), /缺少 note/);
  assert.throws(() => f.w.dismiss('run-test', 'missing', 'reason'), /找不到交接/);
  const result = f.w.dismiss('run-test', id, '目標已換手，內容已人工轉達');
  assert.equal(result.state, 'dismissed');
  const run = f.w.run('run-test'), saved = run.messages.find(x => x.id === id);
  assert.equal(saved.state, 'dismissed');
  assert.equal(saved.dismissed.note, '目標已換手，內容已人工轉達');
  assert.equal(run.history.at(-1).action, 'message-dismiss');
  assert.deepEqual(f.w.relay('run-test'), []);
  assert.ok(!f.w.taijian('run-test').keys.includes(`owner:${id}`));
  assert.throws(() => f.w.dismiss('run-test', id, 'again'), /不是待轉送/);
  assert.equal(await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: () => {} }), 0);
});

test('relay logs a forward left for a human once per process instead of every round', async t => {
  const f = relayFixture(t), signal = new AbortController(), output = [];
  let sends = 0, rounds = 0;
  f.runtime.send = () => { sends++; throw new Error('unknown delivery'); };
  const workers = f.runtime.workers.bind(f.runtime);
  f.runtime.workers = () => { if (++rounds === 5) signal.abort(); return workers(); };
  assert.equal(await runRelay(f.w, 'run-test', { remindInterval: 0, interval: 0.001, signal: signal.signal, output: row => output.push(row) }), 1);
  assert.equal(sends, 1);
  assert.ok(rounds >= 5);
  assert.deepEqual(output.filter(row => !row.type).map(row => !!row.skipped), [false, true]);
  assert.equal(output.filter(row => row.type === 'alert' && row.kind === 'forward').length, 1);
});

test('a full capacity refusal names every holding operation and the owner sync that settles ended members', t => {
  const f = fixture(t); setExecutorLimit(3);
  for (const name of ['one', 'two', 'three']) f.launch('W-001', { reads: [`src/${name}`], writes: [`src/${name}`] });
  const held = Object.values(f.w.run('run-test').operations).filter(x => x.position === 'executor').map(x => x.id);
  assert.equal(held.length, 3);
  const queued = f.launch('W-001', { reads: ['src/four'], writes: ['src/four'] });
  assert.equal(queued.queued, true);
  assert.match(queued.reason, /派工資源已滿（本機執行者上限 3）.*占用中：.*edict sync --run <RunID>/);
  for (const id of held) assert.ok(queued.reason.includes(`操作 ${id}（accepted）`), id);
});

test('a dismissed message stays dismissed when an older refused forward is recovered or reported late', t => {
  const f = relayFixture(t), id = f.first.messageId;
  // A manual forward that Orca refuses without effects returns the original to owner-required.
  f.runtime.send = () => { throw Object.assign(new Error('refused'), { receipt: { ok: false, error: { data: { effectsApplied: false, spawn: { processStarted: false } } } } }); };
  assert.throws(() => f.w.forward('run-test', id), /refused/);
  const forwarded = f.w.run('run-test').messages.find(x => x.forwardOf === id);
  assert.equal(forwarded.state, 'refused');
  assert.equal(f.w.run('run-test').messages.find(x => x.id === id).state, 'owner-required');
  f.w.dismiss('run-test', id, '內容已人工轉達');
  f.runtime.request = () => ({ state: 'absent' });
  assert.equal(f.w.recover('run-test', forwarded.id).state, 'refused');
  assert.equal(f.w.run('run-test').messages.find(x => x.id === id).state, 'dismissed');
  assert.deepEqual(f.w.relay('run-test'), []);
});

test('a continuation for an executor cannot be dismissed because its item result was cleared on send', t => {
  const f = fixture(t), started = f.launch();
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  f.as(f.bingbu);
  f.runtime.send = () => { throw Object.assign(new Error('owner required'), { code: 'consumer_fenced' }); };
  const sent = f.w.message('run-test', started.member.id, 'W-001', 'Bounded correction', undefined, 1);
  assert.equal(sent.state, 'owner-required');
  f.root();
  assert.throws(() => f.w.dismiss('run-test', sent.messageId, '不需要續辦'), /對執行代理的續辦/);
  assert.equal(f.w.run('run-test').messages.find(x => x.id === sent.messageId).state, 'owner-required');
});

test('stalls classify a hooks review, a tool approval and an Orca-failed Dispatch, and relay alerts each once with its own next step', async t => {
  const f = fixture(t), started = f.launch();
  f.root();
  // Evidence shapes recorded from a live Run (relay log of run_196d0722f532).
  const cases = {
    hooks: { handle: 'term_h', state: 'failed', stage: 'agent_readiness', liveness: 'unverifiable', agentWait: { source: 'prompt-text', reason: 'agent-hooks-review-prompt' }, menu: '› 1. Review hooks', draft: null, updatePrompt: false },
    approval: { handle: 'term_a', state: 'ready', stage: 'running', liveness: 'live', agentWait: null, menu: '  › 1. Allow                   Run the tool and continue', draft: null, updatePrompt: false },
    failed: { handle: 'term_f', state: 'failed', stage: 'agent_readiness', liveness: 'unverifiable', agentWait: null, menu: null, draft: null, updatePrompt: false },
    update: { handle: 'term_u', state: 'ready', stage: 'running', liveness: 'live', agentWait: { source: 'prompt-text', reason: 'agent-update-prompt' }, menu: null, draft: null, updatePrompt: false },
  };
  const expected = { hooks: ['hooks-review', 'native-failed'], approval: ['approval'], failed: ['native-failed'], update: ['update-prompt'] };
  for (const [name, evidence] of Object.entries(cases)) {
    f.runtime.stallEvidence = () => evidence;
    const row = f.w.stalls('run-test').find(x => x.dispatchId === started.member.dispatchId);
    assert.deepEqual(row.findings, expected[name], name);
  }
  const fixtureEvidence = { handle: 'term_test', state: 'ready', stage: 'running', liveness: 'live', agentWait: null, draft: null, updatePrompt: false, menu: null };
  const alerts = [];
  f.runtime.remind = (runId, body) => { alerts.push(body); return { messageId: `alert-${alerts.length}` }; };
  // Keep the Dispatch in flight for every case: the stop of a failed Dispatch is not confirmed here.
  f.runtime.stop = () => { throw Object.assign(new Error('stop unconfirmed'), { code: 'timeout' }); };
  for (const name of ['hooks', 'approval', 'failed', 'hooks']) {
    f.runtime.stallEvidence = (runId, dispatchId) => dispatchId === started.member.dispatchId ? cases[name] : fixtureEvidence;
    await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: () => {} });
  }
  const notices = alerts.filter(x => !/relay 沒有在執行/.test(x));
  assert.equal(notices.length, 3);
  assert.match(notices[0], /需要你決定.*hooks 審查.*不代為選擇.*Orca 已判定此派工失敗.*停止它未確認/s);
  assert.match(notices[1], /需要你回應.*工具核准.*不代為核准/s);
  assert.match(notices[2], /派工失敗：.*結束代理或關閉終端.*自動恢復/s);
});

test('relay stops a Dispatch Orca already failed, so it settles and its supervisor can replace it', async t => {
  const f = fixture(t), started = f.launch();
  f.root();
  const failed = { handle: 'term_h', state: 'failed', stage: 'agent_readiness', liveness: 'unverifiable', agentWait: { source: 'prompt-text', reason: 'agent-hooks-review-prompt' }, menu: '› 1. Review hooks', draft: null, updatePrompt: false };
  const clean = { handle: 'term_test', state: 'ready', stage: 'running', liveness: 'live', agentWait: null, draft: null, updatePrompt: false, menu: null };
  f.runtime.stallEvidence = (runId, dispatchId) => dispatchId === started.member.dispatchId ? failed : clean;
  const output = [];
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: row => output.push(row) });
  const stop = output.find(x => x.type === 'stop-failed');
  assert.equal(stop.dispatchId, started.member.dispatchId);
  assert.equal(stop.settled, true);
  assert.equal(f.w.run('run-test').operations[started.operation.id].state, 'settled');
  assert.match(output.find(x => x.type === 'alert' && /hooks/.test(x.body)).body, /已停止.*edict revive/s);
  f.as(f.bingbu);
  const replaced = f.w.replace('run-test', started.member.id, { spec: 'Continue', generation: 1 });
  assert.equal(replaced.confirmed, true);
  // A second round neither stops again nor repeats the alert.
  f.root();
  await runRelay(f.w, 'run-test', { once: true, remindInterval: 0, output: row => output.push(row) });
  assert.equal(output.filter(x => x.type === 'stop-failed').length, 1);
});

test('taijian names the next step of a Review item and, once repeated, how to drop an item no longer needed', t => {
  const f = fixture(t), started = f.launch();
  const file = path.join(f.project, 'src', 'result.txt'); fs.writeFileSync(file, 'done');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test');
  const first = f.w.remind('run-test', { force: true });
  const line = first.attention.find(x => x.key === 'review:W-001').text;
  assert.match(line, /等待刑部驗收成果$/);
  const again = f.w.taijian('run-test').attention.find(x => x.key === 'review:W-001').text;
  assert.match(again, /上次提醒後仍未推進.*edict control cancel --work W-001/);
});


test('a worker send goes as a handoff, and one Orca kept as a passive note is refused and frees the recipient', t => {
  const f = fixture(t), types = [];
  const note = { recorded: { taskId: 'task-1', dispatchId: 'dispatch-1', progressNote: 'note' }, messages: [], recipients: 0, next: 'Recorded as passive progress note' };
  let reply = note;
  f.runtime.send = (runId, dispatchId, body, requestId, type) => { types.push(type); return reply === note ? note : { messageId: `message-${types.length}` }; };
  f.as(f.zhongshu);
  const kept = f.w.message('run-test', f.menxia.id, 'W-001', 'Review the plan', undefined, 1);
  assert.equal(kept.state, 'not-delivered');
  const op = f.w.run('run-test').operations[kept.messageId];
  assert.equal(op.state, 'refused'); assert.equal(op.effectsApplied, false); assert.equal(op.passiveNote, true);
  // Nothing is left unconfirmed, so the next send to the same recipient is admitted.
  reply = { messageId: 'message-worker' };
  assert.equal(f.w.message('run-test', f.menxia.id, 'W-001', 'Review the plan', undefined, 1).state, 'delivered');
  f.root();
  f.w.message('run-test', f.zhongshu.id, undefined, 'Continue planning');
  assert.deepEqual(types, ['handoff', 'handoff', undefined]);
});

test('recover settles an unknown send whose completed request was kept as a passive note', t => {
  const f = fixture(t);
  f.as(f.zhongshu);
  f.runtime.send = () => { throw new Error('send outcome lost'); };
  assert.throws(() => f.w.message('run-test', f.menxia.id, 'W-001', 'Review the plan', undefined, 1), /send outcome lost/);
  const id = f.w.run('run-test').messages.at(-1).id;
  assert.equal(f.w.run('run-test').operations[id].state, 'unknown');
  const note = { recorded: { taskId: 'task-1', dispatchId: 'dispatch-1', progressNote: 'note' }, messages: [], recipients: 0 };
  f.runtime.request = () => ({ state: 'completed', receipt: note });
  f.w.recover('run-test', id);
  const op = f.w.run('run-test').operations[id];
  assert.equal(op.state, 'refused'); assert.equal(op.passiveNote, true);
  assert.equal(f.w.run('run-test').messages.find(x => x.id === id).state, 'refused');
});

test('file digests read in chunks match the digests already stored for delivered files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edict-digest-'));
  const stored = bytes => createHash('sha256').update(JSON.stringify(bytes)).digest('hex');
  for (const size of [0, 1, 1 << 20, (1 << 20) + 1, 3 * (1 << 20) + 7]) {
    const file = path.join(dir, `f${size}`), bytes = Buffer.alloc(size, 0);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 255;
    fs.writeFileSync(file, bytes);
    assert.equal(fileDigest(file), stored(bytes), `size ${size}`);
  }
});

test('root recovers a lost send only after its original head has ended', t => {
  const f = fixture(t), started = f.launch('W-001', { writes: ['src/a.txt'], reads: [] });
  const file = path.join(f.project, 'src/a.txt'); fs.writeFileSync(file, 'v1');
  f.as(started.member); f.w.result('run-test', started.operation.id, { files: [file] });
  f.runtime.rows.find(x => x.dispatchId === started.member.dispatchId).state = 'succeeded';
  f.root(); f.w.sync('run-test'); f.as(f.bingbu);
  f.runtime.send = () => { throw new Error('response lost'); };
  assert.throws(() => f.w.message('run-test', started.member.id, 'W-001', 'Repair file', undefined, 1), /response lost/);
  const op = Object.values(f.w.run('run-test').operations).findLast(x => x.operationKind === 'continuation');
  f.runtime.request = () => ({ state: 'absent' });
  f.runtime.mailbox = [];
  // The sender still runs, so only it may check its own send.
  f.root();
  assert.throws(() => f.w.recover('run-test', op.id), /原呼叫身分/);
  assert.throws(() => f.w.resolve('run-test', op.id, { outcome: 'not-delivered', reason: 'none seen' }), /原呼叫身分/);
  f.runtime.rows.find(x => x.dispatchId === f.bingbu.dispatchId).state = 'succeeded';
  f.w.sync('run-test');
  f.w.recover('run-test', op.id);
  const resolved = f.w.resolve('run-test', op.id, { outcome: 'not-delivered', reason: 'Run mailbox has no message after the request' });
  assert.equal(f.w.run('run-test').operations[op.id].state, 'refused');
  assert.equal(f.w.run('run-test').operations[op.id].resolution.by, 'root');
  assert.ok(resolved);
});

test('chat retains follow-ups, deferral and secondary requests', t=>{
  const f=fixture(t), id='run-test', w=f.w; f.root();
  askReview(w,id,'採用嗎？',null,['W-001'],{kind:'proposal'});
  for(const msg of ['暫緩','還有哪些問題？請先說明。','等一下，先看圖','為什麼']) {
    assert.equal(w.remindAnswer(id,'A1: '+msg).discussion,true);
    assert.deepEqual(w.run(id).userQuestion.blocks,['W-001']);
  }
  w.reviewReply(id,'Q1','已補圖',{stillValid:true});
  assert.equal(w.remindAnswer(id,'A1: 採用').answer,'採用');
  askReview(w,id,'選哪個？');
  const quote='A2: 甲，另請修正 src/c.js';
  w.receive(id,quote);
  w.remindAnswer(id,quote);
  const row=w.requests(id).rows.find(r=>r.answerTo==='Q2');
  assert.equal(row.parts[1].text,'另請修正 src/c.js');
  assert.throws(()=>w.routeRequest(id,row.id,[],'處理完',true),/未核對/);
  const more=w.receive(id,'修正登入並補測試');
  assert.throws(()=>w.routeRequest(id,more.id,[],'已說明登入',true),/未核對/);
});

test('reordered choices reject stale ordinal, identical item keeps decision', t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  askReview(w,id,'採用？',null,[],{brief});
  assert.throws(()=>w.remindAnswer(id,'A1: 丙'),/選項已更新或不存在/);
  for (const answer of ['還沒決定','可以先查一下成本嗎']) assert.ok(w.remindAnswer(id,'A1: '+answer).discussion);
  w.reviewReply(id,'Q1','改順序',{brief:{...brief,options:[...brief.options].reverse()}});
  assert.throws(()=>w.remindAnswer(id,'A1: 甲'),/選項已更新/);
  w.remindWithdraw(id,'Q1','已取代');
  const q=askReview(w,id,'逐項',null,[],{items:[{title:'a'},{title:'b'}]}).userQuestion;
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number:2,revision:q.revision,changes:[{index:1,action:'回答',text:'甲'}]});
  w.reviewReply(id,'Q2','補充',{item:2,content:'',files:[]});
  assert.equal(w.run(id).userQuestion.parts[1].decision,'甲');
  w.reviewReply(id,'Q2','內容變更',{item:2,content:'變更'});
  assert.equal(w.run(id).userQuestion.parts[1].decision,undefined);
});

test('root handoff held for new intake, explicit resume sends once',t=>{
 const f=fixture(t),w=f.w,id='run-test';f.root();
 const body='核對原始參考'.repeat(85);
 const send=(text,resume)=>w.message(id,f.zhongshu.id,'W-001',text,undefined,1,'handoff',false,false,false,resume);
 const incoming=w.receive(id,'為什麼你可以完全無視這些內容?');
 const before=f.runtime.calls.length;
 const draft=send(body);
 assert.equal(draft.sent,false);assert.equal(draft.request,incoming.id);
 assert.equal(f.runtime.calls.length,before);
 const result=w.routeRequest(id,incoming.id,['W-001'],'已確認',true,[],['W-001']);
 assert.equal(result.drafts[0].spec.resume,draft.draft);
 assert.equal(send(undefined,draft.draft).state,'delivered');
 assert.throws(()=>send(undefined,draft.draft),/草稿已失效/);
 assert.equal(f.runtime.calls.filter(x=>x.body===body).length,1);
});
test('pausing a single work leaves unrelated dispatch open',t=>{
 const f=fixture(t),w=f.w,id='run-test';f.root();f.add('W-002');
 const r=w.receive(id,'暫停 W-002');
 assert.deepEqual(w.requests(id,r.id).rows[0].check,['W-002']);
 assert.equal(w.message(id,f.zhongshu.id,'W-001','繼續查證',undefined,1).state,'delivered');
 const held=w.message(id,f.zhongshu.id,'W-002','第二工作',undefined,1);
 assert.equal(held.sent,false);
 assert.throws(()=>w.routeRequest(id,r.id,[],'已處理',true,[],['W-002']),/control pause/);
 w.control(id,'pause','W-002');
 w.routeRequest(id,r.id,['W-002'],'已停',true);
 assert.ok(!w.run(id).handoffDrafts['W-002']);
});
test('root handoff cannot reuse a draft after a global pause',t=>{
 const f=fixture(t),w=f.w,id='run-test';f.root();
 w.receive(id,'全部暫停');
 const held=w.message(id,f.zhongshu.id,'W-001','舊指示',undefined,1);
 assert.equal(held.sent,false);
 w.control(id,'pause');
 assert.throws(()=>w.message(id,f.zhongshu.id,'W-001',undefined,undefined,1,'handoff',false,false,false,held.draft),/草稿已失效/);
 assert.ok(!f.runtime.calls.some(x=>x.body==='舊指示'));
});
test('later instructions block unconsumed grants and dispatch, unrelated ones can be resolved', t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const execution={title:'改字',requirement:'更新文字',writes:['src/message.js'],acceptance:['顯示完整']};
  const {number,revision}=w.remindAsk(id,'是否執行？',null,[],{kind:'authorization',brief:{background:'現況',proposal:'修改'},execution}).userQuestion;
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number,revision,changes:[{index:0,action:'授權執行'}]});
  assert.ok(w.taijian(id).attention.some(x=>x.key==='grant:Q1'));
  const add=(extra={})=>w.add(id,{...execution,authorization:'Q1',reason:'修改文字',...extra},{requireRoute:true});
  assert.throws(()=>add({commitFiles:execution.writes}),/移除 commitFiles/);
  assert.throws(()=>add({title:'改動'}),/核對 title/);
  const next=w.receive(id,'進度如何？');
  assert.throws(add,/核對後續/);
  assert.throws(()=>w.routeRequest(id,next.id,[],'已回報',true),/先核對/);
  w.routeRequest(id,next.id,[],'已回報',true,[],['Q1','W-001']);
  const work=add();
  assert.equal(work.basis.grant.id,'Q1');
  assert.deepEqual(work.basis.grant.execution.writes,execution.writes);
  w.receive(id,'先不要改檔案');
  f.as(f.shangshu);
  assert.throws(()=>f.head('bingbu',work.id),/核對後續/);
});

test('only retry a draft when the native preflight positively refused it',t=>{
  const f=fixture(t),start=f.launch(),id='run-test';f.root();
  let calls=0;
  f.runtime.stallEvidence=(_,dispatchId)=>({liveness:'live',draft:dispatchId===start.member.dispatchId?start.operation.spec:null});
  f.runtime.submitDraft=()=>{if(++calls===1) throw Object.assign(Error('menu'),{code:'EDICT_DRAFT_NOT_SENT'});return {sent:true}};
  for(let i=0;i<3;i++)f.w.stalls(id,{unstick:true});
  assert.equal(calls,2);
});

test('new instructions follow both ordinary project tasks and busy tasks during carry',t=>{
  const f=fixture(t),w=f.w,id='run-test';
  const start=f.launch();
  f.root();
  f.runtime.open=()=> 'run-next';
  w.open('next',id);
  const r=w.receive('run-next','先不要改任何檔案');
  assert.deepEqual(w.requests('run-next').rows[0].check,['W-001']);
  assert.throws(()=>w.routeRequest('run-next',r.id,[],'ok',true),/先核對/);
  w.control('run-next','pause','W-001');
  w.routeRequest('run-next',r.id,[],'paused',true);
  f.runtime.rows.find(x=>x.dispatchId===start.member.dispatchId).state='succeeded';
  w.sync(id); w.carry(id);
  assert.equal(w.run('run-next').items['W-001'].paused,true);
});
test('an explicit withdrawal removes an unused grant and reminder',t=>{
  const f=fixture(t),w=f.w,id='run-test';f.root();
  const execution={title:'改字',requirement:'更新文字',writes:['src/message.js'],acceptance:['顯示完整']};
  const {number,revision}=w.remindAsk(id,'是否執行？',null,[],{kind:'authorization',brief:{background:'現況',proposal:'修改'},execution}).userQuestion;
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number,revision,changes:[{index:0,action:'授權執行'}]});
  const r=w.receive(id,'撤回 Q1 授權');
  const add=()=>w.add(id,{...execution,authorization:'Q1',reason:'修改文字'},{requireRoute:true});
  assert.throws(add,/核對後續/);
  w.remindWithdraw(id,'Q1','撤回授權');
  w.routeRequest(id,r.id,[],'已撤回',true,[],['W-001']);
  assert.throws(add,/授權/);
  assert.ok(!w.taijian(id).attention.some(x=>x.key==='grant:Q1'));
});

test('all project write routes hold dispatch until later messages are reconciled',t=>{
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  for (const route of [{reason:'修正程式'},{userQuote:'更新顯示'}])
    w.add(id,{title:'改字',requirement:'更新文字',writes:['src/message.js'],acceptance:['顯示完整'],...route},{requireRoute:true});
  const r=w.receive(id,'先不要修改檔案');
  const refs=w.requests(id,r.id).rows[0].check;
  assert.deepEqual(refs,['W-001','W-002','W-003']);
  f.as(f.bingbu);
  assert.throws(()=>f.launch(),/核對後續/);
  f.root();
  for(const ref of refs)w.control(id,'pause',ref);
  w.routeRequest(id,r.id,[],'已暫停',true);
  f.as(f.bingbu);
  assert.throws(()=>f.launch(),/暫停/);
});
test('conditional instructions and directories cannot use single-file permission',t=>{
  const f=fixture(t),id='run-test';f.root();
  for(const [file,note] of [['src',''],['src/c.js','，僅供討論'],['src/c.js','，等我同意才動手']]){
    const requirement='現在修正 '+file+' 的錯誤',userQuote=requirement+note;
    f.w.receive(id,userQuote);
    assert.throws(()=>f.w.add(id,{title:'修正',userQuote,requirement,writes:[file],acceptance:['測試'],directPart:1},{requireRoute:true}),/交辦/);
  }
});

test('alignment: ten discussion turns keep the stop and never grant a decision',t=>{
  const f=fixture(t), id='run-test', w=f.w; f.root();
  askReview(w,id,'方向？');
  for(let n=0;n<10;n++){
    const quote='A1: '+(n===9?'先不要修改任何檔案':'我想先了解兩個做法的差別 '+n);
    const {id:receipt}=w.receive(id,quote);
    const result=w.remindAnswer(id,quote);
    assert.equal(result.discussion,true);
    assert.equal(result.pendingRequest,receipt);
    assert.equal(w.requests(id,receipt).rows[0].text,quote);
    if(n<9){
      w.reviewReply(id,'Q1','補充 '+n);
      w.routeRequest(id,receipt,[],'已回覆，原任務不變',true,[],['W-001']);
    }
  }
  assert.equal(w.run(id).userQuestion.parts[0].log.length,19);
  f.as(f.bingbu);
  assert.throws(()=>f.launch(),/核對後續/);
});

test('alignment: stale web choice retains the accompanying stop once',t=>{
  const f=fixture(t), id='run-test', w=f.w; f.root();
  const {number,revision}=askReview(w,id,'位置？',null,[],{brief}).userQuestion;
  const request={number,revision,messageId:'original',changes:[{index:0,action:'回答',text:'乙，先別發布'}]};
  const epoch=coordinatorEpoch(w.run(id));
  w.reviewReply(id,'Q1','已換方案',{title:'新版',brief:{...brief,options:[...brief.options].reverse()}});
  const event=w.reviewFeedback(id,epoch,request);
  assert.equal(w.reviewFeedback(id,epoch,request),event);
  assert.equal(w.requests(id).total,1);
  assert.equal(w.run(id).userQuestion.parts[0].decision,undefined);
  assert.equal(w.run(id).feedback.at(-1).stale,true);
  f.as(f.bingbu);
  assert.throws(()=>f.launch(),/核對後續/);
});

test('alignment: a blocking question and web follow-up each hold dispatch',t=>{
  const f=fixture(t), id='run-test', w=f.w; f.root();
  const {number,revision}=askReview(w,id,'是否繼續？',null,['W-001']).userQuestion;
  f.as(f.bingbu);assert.throws(()=>f.launch(),/待處理/);
  f.root();
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number,revision,changes:[{index:0,action:'回覆',text:'先停手'}]});
  w.remindWithdraw(id,'Q1','不再重問');
  f.as(f.bingbu); assert.throws(()=>f.launch(),/核對後續/);
});

test('alignment: stop after preparation wins before native start',t=>{
  const f=fixture(t),id='run-test',w=f.w;
  const prepared=w.prepare(id,'bingbu','executor','W-001',{generation:1,spec:'Write assigned file'});
  const count=f.runtime.calls.length;
  f.root();w.receive(id,'先不要動檔案');f.as(f.bingbu);
  assert.throws(()=>w.startPrepared(id,prepared),/核對後續/);
  assert.equal(f.runtime.calls.length,count);
  assert.equal(w.run(id).operations[prepared.operation.id].state,'refused');
});

test('alignment: an approval condition cannot be dropped by changing the route',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const requirement='現在修正 src/c.js 的錯誤',userQuote=requirement+'，先提方案，收到我的許可再實作';
  w.receive(id,userQuote);
  for(const route of [{userQuote,directPart:1},{userQuote},{reason:'需要程式修改'}])
    assert.throws(()=>w.add(id,{title:'改字',requirement,writes:['src/c.js'],acceptance:['確認文字'],...route},{requireRoute:true}),/交辦/);
});

test('alignment: explicit file scopes and conditional commands stay distinct',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const add=(requirement,writes)=>w.add(id,{title:'修正',requirement,userQuote:requirement,writes,acceptance:['核對結果']},{requireRoute:true});
  for(const suffix of ['之前先讓我看計畫','會影響資料嗎','的錯誤要等主管點頭才能開始','的錯誤但請勿動手']){
    const quote='修正 src/a.js '+suffix;
    const {id:ref}=w.receive(id,quote);
    assert.throws(()=>add(quote,['src/a.js']),/交辦/);
    w.routeRequest(id,ref,[],'已回應',true,[],['W-001']);
  }
  const quote='修正 src/a.js 和 src/b.js 的錯誤';
  w.receive(id,quote);
  assert.throws(()=>add(quote,['src/a.js','src/c.js']),/交辦/);
  const direct=add(quote,['src/a.js','src/b.js']);
  assert.equal(direct.id,'W-002');
  assert.equal(direct.basis.sources[0].text,quote);
});

test('alignment: a later stop also holds Hanlin delegation',t=>{
  const f=fixture(t),id='run-test',w=f.w; f.root();
  const head=w.launch(id,'hanlin','head',undefined,{spec:'待命'}).member;
  w.receive(id,'先不要改任何檔案');
  f.as(head);
  assert.throws(()=>w.launch(id,'hanlin','executor',undefined,{spec:'改字',writes:['src/a.js']}),/核對後續/);
});

test('alignment: a paused instruction requires a new scoped release',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const r=w.receive(id,'先停手 等我點頭才能恢復');
  w.control(id,'pause','W-001');
  w.routeRequest(id,r.id,[],'已暫停',true);
  assert.throws(()=>w.control(id,'resume','W-001'),/恢復指令/);
  w.receive(id,'恢復 W-002');
  assert.throws(()=>w.control(id,'resume','W-001'),/恢復指令/);
  w.receive(id,'恢復 W-001');
  w.control(id,'resume','W-001');
  assert.equal(w.run(id).items['W-001'].paused,false);
});

test('alignment: ordinal with a follow-up question remains open',t=>{
  const f=fixture(t),id='run-test'; f.root(); askReview(f.w,id,'下一步？');
  assert.equal(f.w.remindAnswer(id,'A1: 甲\n這樣會更快嗎？').discussion,true);
  assert.equal(f.w.run(id).userQuestion.number,1);
});

test('alignment: resolving all receipts cannot revive an older permission',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const requirement='請修正 src/c.js 的 null 輸入';
  const a=w.receive(id,requirement),b=w.receive(id,'先不要改檔');
  w.routeRequest(id,b.id,[],'已取代',true,[],['W-001'],[a.id]);
  w.routeRequest(id,a.id,[],'已作廢',true,[],['W-001']);
  assert.equal(w.requests(id).total,0);
  assert.throws(()=>w.add(id,{title:'修改',requirement,userQuote:requirement,writes:['src/c.js'],acceptance:['核對']},{requireRoute:true}),/交辦/);
  askReview(w,id,'研究方向？',null,[],{kind:'discussion'});
  w.remindWithdraw(id,'Q1','已釐清');
  w.receive(id,requirement);
  assert.equal(w.add(id,{title:'修改',requirement,userQuote:requirement,writes:['src/c.js'],acceptance:['核對']},{requireRoute:true}).id,'W-002');
});

test('alignment: resolving the newest stop first cannot restore an older resume',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const r=w.receive(id,'停手');
  w.control(id,'pause','W-001');w.routeRequest(id,r.id,[],'暫停',true);
  w.receive(id,'恢復 W-001');
  const later=w.receive(id,'打錯了先別恢復');
  w.routeRequest(id,later.id,[],'維持暫停',true);
  assert.throws(()=>w.control(id,'resume','W-001'),/恢復指令/);
});

test('alignment: identical text can express a newer intent, retries cannot',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const {number,revision}=askReview(w,id,'下一步？').userQuestion;
  const post=(messageId,text)=>w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{messageId,number,revision,changes:[{index:0,action:'回覆',text}]});
  const a=post('one','先不要動'); post('two','可以繼續');
  const b=post('three','先不要動');
  assert.notEqual(a,b);assert.equal(post('three','先不要動'),b);
  assert.throws(()=>post('three','可以繼續'),/訊息編號/);
  assert.equal(w.requests(id).total,3);
});

test('alignment: a new Hanlin cannot bypass an earlier pending instruction',t=>{
  const f=fixture(t),id='run-test',w=f.w; f.root();
  w.receive(id,'先不要改任何檔案');
  const head=w.launch(id,'hanlin','head',undefined,{spec:'待命'}).member;
  f.as(head);
  assert.throws(()=>w.hanlinClaim(id,['src/a.js']),/核對後續/);
  assert.throws(()=>w.launch(id,'hanlin','executor',undefined,{spec:'改字',writes:['src/a.js']}),/核對後續/);
});
test('alignment: complete ordinary requests enter planning once, including tests',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  for(const [requirement,writes] of [
    ['修正登入錯誤，更新使用文件，並確認安裝步驟可用。',['src/login.js','README.md']],
    ['請修正 src/a.js 的登入錯誤並確認測試通過。',['src/a.js']],
    ['請修正 src/b.js 的錯誤並執行測試',['src/b.js']],
    ['請修好登入逾時，補上測試並更新說明。',['src/login.js','test/login.js','README.md']]
  ]){
    const receipt=w.receive(id,requirement);
    const add=()=>w.add(id,{title:'修正',requirement,userQuote:requirement,writes,acceptance:['驗證']},{requireRoute:true});
    assert.equal(add().route.intake,receipt.id);
    assert.throws(add,/交辦/);
  }
});
test('alignment: pre-existing changes never enter an automatic Git job',t=>{
  const f=fixture(t); f.root();
  execFileSync('git',['-C',f.project,'init','-q']);
  fs.writeFileSync(path.join(f.project,'src','local.txt'),'local edit');
  assert.throws(()=>f.add('W-002',{commitFiles:['src/local.txt']}),/已有未提交/);
});

test('alignment: verified scopes cover the full request without granting release',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  for(const [requirement,writes,allowed] of [
    ['更新文件就好',['src/billing.js'],false],
    ['請新增忘記密碼功能',['src/reset.js'],true],
    ['請修正登入時無法連線',['src/login.js'],true],
    ['請修正登入錯誤，請勿提交',['src/login.js'],true],
    ['修正登入錯誤，確認我同意後才可修改及測試',['src/login.js'],false],
    ['修正登入錯誤，確認先不要修改只做測試',['src/login.js'],false],
    ['修正登入錯誤只限前端',['backend/login.js'],false],
    ['修正登入錯誤前先問我',['src/login.js'],false],
    ['修改登入頁的文字須經我看過才可以動手',['src/login.js'],false],
    ['請修改登入頁但須待我點頭才可動手',['src/login.js'],false],
    ['請修正 src/a.js 的錯誤並更新 src/b.js',['src/a.js'],false],
    ['請修正 src/a.js 的錯誤並更新 src/b.js',['src/a.js','src/b.js'],true],
    ['修正登入錯誤，更新使用文件，並確認安裝步驟可用。\n請列出各項交付物和驗證結果。對外發布前先問我。',['src/login.js','README.md'],true]
  ]){
    const r=w.receive(id,requirement);
    const add=()=>w.add(id,{title:'修改',requirement,userQuote:requirement,writes,acceptance:['測試']},{requireRoute:true});
    if(allowed) assert.equal(add().route.intake,r.id);
    else assert.throws(add,/交辦/);
  }
  askReview(w,id,'怎麼做？');
  assert.equal(w.remindAnswer(id,'A1: 甲\n能否先解釋差異').discussion,true);
});

test('alignment: one pending clarification survives restart without blocking unrelated work',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  f.add('W-002'); f.add('W-003');
  const ask=client=>askReview(client,id,'尚缺使用者的交付偏好',null,['W-002'],{kind:'clarification'});
  const first=ask(w);
  const restored=new Workflow(w.session,f.runtime);
  const second=ask(restored);
  assert.equal(second.reused,true);
  assert.equal(second.userQuestion.number,first.userQuestion.number);
  assert.equal(restored.run(id).history.filter(e=>e.action==='user-question').length,1);
  f.as(f.bingbu);assert.ok(f.launch().member.dispatchId);
  f.as(f.zhongshu);assert.ok(f.plan('W-003').digest);
});

test('alignment: every requested deliverable must appear in scope and survive planning',t=>{
  const f=fixture(t),id='run-test',w=f.w;f.root();
  const add=(requirement,writes)=>w.add(id,{title:'修正',requirement,userQuote:requirement,writes,acceptance:['測試']},{requireRoute:true});
  for(const [quote,writes] of [
    ['修正登入錯誤會不會造成其他問題',['src/login.js']],
    ['修正 src/a.js 的錯誤會不會造成問題',['src/a.js']],
    ['請修正登入錯誤',['src/billing.js','.github/workflows/deploy.yml']],
    ['修正登入錯誤，更新使用文件，並確認安裝步驟可用。',['README.md']],
    ['修正 src/login.js 的錯誤，補上測試',['src/login.js']]
  ]){
    w.receive(id,quote);
    assert.throws(()=>add(quote,writes),/交辦/);
  }
  const label='請把登入頁按鈕改成「送出」';
  w.receive(id,label);
  assert.ok(add(label,['src/login.js']).route.intake);
  const quote='請幫我修好登入逾時並補回歸測試。';
  w.receive(id,quote);
  const item=add(quote,['src/login.js','test/login.js']);
  assert.ok(item.acceptance.includes('補回歸測試'));
  f.as(f.zhongshu);
  const plan={description:'處理逾時',generation:1,writes:['src/login.js']};
  assert.throws(()=>w.plan(id,item.id,plan),/漏列/);
  const all={...plan,writes:item.writes,description:'src/login.js：修正登入逾時'};
  assert.throws(()=>w.plan(id,item.id,all),/選檔依據.*test\/login/);
  assert.ok(w.plan(id,item.id,{...all,description:all.description+'\ntest/login.js：驗證逾時重試'}).digest);
});

test('alignment: explicit local-only choice survives closure and reload without a Git question',t=>{
  const f=fixture(t,{requirement:'修正登入錯誤，請勿提交'}),id='run-test';
  execFileSync('git',['-C',f.project,'init','-q']);
  f.as(f.zhongshu);
  const plan=f.w.plan(id,'W-001',{generation:1,description:'Write src/result.txt',reads:['src'],writes:['src'],acceptanceBy:'menxia'});
  f.as(f.menxia); f.approve(plan.digest);
  f.as(f.bingbu); const started=f.launch();
  const file=path.join(f.project,'src/result.txt');
  fs.writeFileSync(file,'deliver');
  f.as(started.member);
  const {result}=f.w.result(id,started.operation.id,{files:[file]});
  f.runtime.rows.find(x=>x.dispatchId===started.member.dispatchId).state='succeeded';
  f.root(); f.w.sync(id); f.as(f.menxia);
  f.w.review(id,'W-001',{generation:1,kind:'closure-confirmation',digest:result.digest,verdict:'approved',evidence:[f.proof]});
  f.root();
  const run=new Workflow('codex:workflow',f.runtime).run(id);
  assert.deepEqual(run.items['W-001'].gitLinks,[{local:true,reason:'請勿提交'}]);
  assert.ok(!run.userQuestion && !run.items['W-002']);
});

test('returned proposal leaves review immediately while the original work stays gated',t=>{
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  f.add('W-002');
  const old=askReview(w,id,'舊圖？',null,['W-001'],{kind:'proposal'}).userQuestion;
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number:1,revision:old.revision,changes:[{index:0,action:'回覆',text:'畫面不一致，請重做'}]});
  assert.throws(()=>w.reviewReply(id,'Q1','這版不用了'),/rework/);
  assert.equal(w.reviewReply(id,'Q1','重做中',{rework:true}).left,0);
  const fresh=new Workflow('codex:workflow',f.runtime);
  const r=fresh.run(id);
  assert.equal(r.userQuestion,null);
  assert.equal(r.reviewArchive[0].parts[0].log.at(-1).text,'畫面不一致，請重做');
  assert.equal(r.items['W-002'].cancelled,false);
  assert.throws(()=>fresh.remindAnswer(id,'A1: 採用'));
  assert.throws(()=>fresh.remindWithdraw(id,'Q1','再撤一次'),/仍待新版/);
  const [entry] = fresh.show(id,'W-001').reviews[0].discussion;
  assert.equal(entry.excerpt,'畫面不一致，請重做');
  assert.equal(entry.action,'回覆');
  assert.ok(entry.at);
  f.as(f.bingbu);
  assert.ok(!('discussion' in fresh.show(id,'W-001').reviews[0]));
  f.root();
  assert.deepEqual(fresh.show(id,'W-001').pendingRework,[1]);
  const held=fresh.show(id,'W-001').items[0];
  assert.equal(held.status,'Blocked');
  assert.match(held.blockedReason,/Q1.*等待新版/);
  assert.deepEqual(fresh.show(id,'W-002').pendingRework,[]);
  const receipt=fresh.requests(id).rows[0];
  fresh.routeRequest(id,receipt.id,[],'已交重做',true,receipt.parts.map((p,i)=>({part:i+1,link:'W-002'})),receipt.check);
  f.as(f.bingbu); assert.throws(()=>f.launch(),/等待新版/); f.root();
  const next=askReview(fresh,id,'新版圖？',null,[],{kind:'proposal',replaces:'Q1'}).userQuestion;
  assert.equal(next.number,2);
  assert.deepEqual(next.blocks,['W-001']);
  assert.equal(fresh.run(id).reviewArchive[0].replacedBy,'Q2');
  assert.equal(fresh.show(id,'W-002').history.find(x=>x.id===receipt.id).sourceId,receipt.id);
  assert.equal(fresh.requests(id,receipt.id).resolved.text,'畫面不一致，請重做');
  f.as(f.bingbu); assert.throws(()=>fresh.requests(id,receipt.id),/太子/); f.root();
  assert.equal(fresh.show(id,'W-001').reviews[0].replacedBy,'Q2');
  assert.throws(()=>askReview(fresh,id,'另一版？',null,[],{kind:'proposal',replaces:'Q1'}),/待重做/);
  f.as(f.bingbu); assert.throws(()=>f.launch(),/審奏問題/);
});

test('scoped compact work query omits unrelated review history and obsolete settled payloads',t=>{
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  w.mutate(id,r=>{
    r.reviewArchive=[{number:97,question:'unrelated'.repeat(10000)}];
    r.operations.old={id:'old',work:'W-001',generation:0,revision:0,state:'settled',spec:'old'.repeat(10000)};
    r.messages.push({id:'old',work:'W-001',generation:0,state:'delivered',body:'old'.repeat(10000)});
  });
  f.as(f.bingbu);
  const active=f.launch();
  f.root();
  const view=w.show(id,'W-001');
  const dispatch=view.operations[active.operation.id];
  assert.ok(dispatch && !('physicalReads' in dispatch) && !('physicalWrites' in dispatch));
  assert.ok(w.show(id,'W-001',{full:true}).operations[active.operation.id].physicalReads);
  assert.ok(!view.reviewArchive && !view.operations.old);
  assert.deepEqual(view.omitted,{operations:1,messages:1});
  assert.ok(w.show(id,'W-001',{full:true}).operations.old.spec.length>1000);
});

test('alignment: a replacement preserves the full amendment and cannot widen a cancelled scope',t=>{
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  const writes=['total.mjs','total.test.mjs','README.md'];
  f.add('W-002',{writes,requirement:'先扣退款，不提交'});
  const change='退款不要扣總額，另列退款合計。保留原本 paid 與 pending 的總額，更新 total.mjs、total.test.mjs、README.md，CLI 不改。';
  const add=(requirement,files=writes)=>w.add(id,{title:'退款另計',requirement,userQuote:requirement,writes:files,replaces:'W-002',acceptance:['核對金額']},{requireRoute:true});
  w.receive(id,change);
  assert.throws(()=>add(change),/改版/);
  w.control(id,'cancel','W-002');
  for (const text of [change+'先暫停',change+'可以嗎？',change.replace('README.md','cli.mjs')]) {
    w.receive(id,text);
    assert.throws(()=>add(text,text.includes('cli.mjs')?[...writes.slice(0,2),'cli.mjs']:writes),/改版/);
  }
  assert.throws(()=>add(change),/改版/);
  const latest=w.receive(id,change);
  const item=add(change);
  assert.equal(item.route.intake,latest.id);
  assert.equal(item.localOnlyQuote,'不提交');
  assert.ok(item.acceptance.includes('CLI 不改'));
  assert.equal(w.run(id).items['W-002'].replacedBy,item.id);
  assert.throws(()=>add(change),/改版/);
});

test('work manifest pages preserve the exact delivery and scope', t=>{
  const f=fixture(t), w=f.w,id='run-test';f.root();
  f.add('W-002');
  const files=Array.from({length:101},(_,i)=>({file:path.join(f.project,'src',String(i)),digest:'abc'}));
  const run=w.run(id);
  run.items['W-002'].result={files,digest:'version'};
  w.run=()=>run;
  const page=n=>w.show(id,'W-002',{page:n});
  assert.deepEqual([1,2,3].flatMap(n=>page(n).files),files);
  assert.equal(page(3).digest,'version');
  assert.throws(()=>page(4),/頁數/);
  f.as(f.bingbu);
  assert.throws(()=>page(1),/範圍/);
});

test('relay resumes the actual supervisor once after owner replacement delivery', async t => {
  const f = fixture(t), id = 'run-test', started = f.launch();
  const finish = member => {
    f.runtime.rows.find(x => x.dispatchId === member.dispatchId).state = 'succeeded';
    f.root();
    f.w.sync(id);
  };
  finish(started.member);
  const next = f.w.replace(id, started.member.id, {spec:'Continue implementation', generation:1}, {revive:true});
  f.as(next.member);
  const file = path.join(f.project, 'src/result.txt');
  fs.writeFileSync(file, 'replacement-result');
  f.w.result(id, next.operation.id, {files:[file]});
  finish(next.member);
  const supervisor = f.bingbu.dispatchId;
  const now = Date.now();
  f.runtime.stallEvidence = (_, dispatch) => ({ liveness:'live', activity:dispatch === supervisor ? 'idle' : 'working', lastOutputAt:now-5000 });
  const stalls = f.w.stalls.bind(f.w);
  f.w.stalls = (run, options) => stalls(run, {...options,now:now+61000});
  const out = [];
  for (let i=0;i<2;i++) await runRelay(f.w,id,{once:true,remindInterval:0,output:row=>out.push(row)});
  const notices = f.runtime.calls.filter(x=>x.body?.includes(next.operation.id));
  assert.deepEqual(notices.map(x=>x.dispatchId),[supervisor],JSON.stringify(out));
  assert.equal(f.w.run(id).messages.filter(m=>m.replacementResult===next.operation.id).length,1);
  assert.equal(f.runtime.calls.some(x=>x.remind?.includes('接替成員')),false);
});

test('research basis keeps source words separate and invalidates corrected plans', t=>{
  const f=fixture(t), w=f.w, id='run-test'; f.root();
  const quote='統一呈現，不可擠壓現有內容', r=w.receive(id,quote);
  const basis={sources:[r.id],assumptions:['相同尺寸']};
  const create=basis=>w.add(id,{id:'W-002',title:'版面研究',requirement:'同尺寸',writes:['results'],acceptance:['比較版面'],reason:'研究',basis},{requireRoute:true});
  assert.throws(()=>create(undefined),/basis/);
  assert.throws(()=>create({...basis,sources:['R999']}),/交辦原文/);
  const item=create(basis);
  assert.equal(item.basis.sources[0].text,quote);
  f.as(f.zhongshu);
  const plan=w.plan(id,item.id,{generation:1,description:'比較版面',writes:['results']});
  f.as(f.menxia);
  const review={generation:1,kind:'plan-approval',digest:plan.digest,verdict:'approved',evidence:[f.proof]};
  assert.throws(()=>w.review(id,item.id,review),/basisReview/);
  assert.throws(()=>w.review(id,item.id,{...review,basisReview:'已核對 R9999'}),/引用/);
  w.review(id,item.id,{...review,verdict:'rejected',reason:'沒有要求同尺寸'});
  f.root();
  const corrected=w.amend(id,item.id,{generation:1,reason:'移除預設結論',requirement:'比較呈現方式',basis:{sources:[r.id],assumptions:[]}});
  assert.equal(corrected.item.plan,null);
  assert.equal(corrected.amendment.changes.requirement.from,'同尺寸');
  assert.equal(corrected.item.requirement,'比較呈現方式');
  f.as(f.menxia);
  assert.throws(()=>w.review(id,item.id,{...review,basisReview:r.id+' 核對原文'}),/方案版本/);
});

test('stall report separates internal review from actual review page questions',t=>{
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  f.add('W-002'); f.as(f.zhongshu); f.plan('W-002'); f.root();
  const board=()=>briefOf(workflowBoard(w.session,id)[0]);
  assert.match(board().root,/審查頁無待答題/);
  assert.match(w.stallReport(id).steps.find(x=>x.work==='W-002').next,/門下/);
  askReview(w,id,'確認畫面？',null,['W-002'],{kind:'proposal'});
  assert.equal(w.stallReport(id).reviewPage,1);
  assert.match(board().open.find(x=>x.id==='W-002').reviewStep,/Q1 審查頁/);
  assert.doesNotMatch(board().root,/無待答題/);
});

test('media review requires opening a matching preview and comparing original sources',t=>{
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  const file=path.join(f.project,'screen.png');
  fs.writeFileSync(file,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
  const basis={sources:[w.receive(id,'不要擠壓').id],assumptions:[],comparison:'對照原畫面'};
  const submit=basis=>askReview(w,id,'驗收？',file,[],{kind:'artifact',basis});
  askReview(w,id,'先討論？',file,[],{kind:'discussion'});
  assert.throws(()=>submit(basis),/inspect/);
  f.as(f.bingbu);
  assert.throws(()=>w.inspectMedia(id,file),/太子/);
  f.root();
  const preview=w.inspectMedia(id,file);
  assert.throws(()=>submit(basis),/inspect/);
  assert.throws(()=>w.mediaPreview(id,file,true),/無效/);
  assert.equal(w.mediaPreview(id,preview,true,true),fs.readFileSync(file).toString('base64'));
  fs.appendFileSync(preview,'tamper');
  assert.throws(()=>w.mediaPreview(id,preview,true),/預覽已變更/);
  assert.throws(()=>submit(),/basis/);
  assert.throws(()=>submit({...basis,comparison:''}),/comparison/);
  const original=askReview(w,id,'沿用？',null,[],{kind:'proposal'}).userQuestion;
  const ref='Q'+original.number;
  const fromAnswer={...basis,sources:[ref]};
  assert.throws(()=>submit(fromAnswer),/找不到已回答/);
  w.reviewFeedback(id,coordinatorEpoch(w.run(id)),{number:original.number,revision:original.revision,changes:[{index:0,action:'不採用',text:'不擠壓'}]});
  const reviewed=askReview(w,id,'核對來源？',file,[],{kind:'artifact',basis:fromAnswer}).userQuestion;
  assert.match(reviewed.mediaReview.sources[0].text,/不擠壓/);
  const q=submit(basis).userQuestion;
  assert.equal(q.mediaReview.sources[0].text,'不要擠壓');
  fs.appendFileSync(file,'changed');
  assert.throws(()=>w.reviewReply(id,'Q'+q.number,'修訂',{files:[file],basis}),/inspect/);
  assert.throws(()=>askReview(w,id,'新驗收？',file,[],{kind:'artifact',basis}),/inspect/);
});

test('video requires every segment and clears the failed submission only at delivery',t=>{
  const local=path.join(os.homedir(),'.local','share','edict','bin',process.platform==='win32'?'ffmpeg.exe':'ffmpeg');
  const encoder=fs.existsSync(local)?local:'ffmpeg';
  if(spawnSync(encoder,['-version'],{windowsHide:true}).error?.code==='ENOENT') return t.skip('FFmpeg unavailable');
  const f=fixture(t),w=f.w,id='run-test'; f.root();
  const basis={sources:[w.receive(id,'看影片').id],assumptions:[],comparison:'依據影片'};
  const video=path.join(f.project,'review.mp4');
  execFileSync(encoder,['-v','error','-f','lavfi','-i','testsrc=size=128x64:rate=8','-t','10','-movflags','+faststart',video],{windowsHide:true});
  const sheet=w.inspectMedia(id,video);
  assert.equal(fs.readFileSync(sheet).subarray(0,3).toString('hex'),'ffd8ff');
  const submitVideo=()=>askReview(w,id,'影片驗收？',video,[],{kind:'artifact',basis});
  w.mediaPreview(id,sheet,true);
  assert.throws(submitVideo,/inspect/);
  assert.equal(w.stallReport(id).failedReviews.length,1);
  const second=w.inspectMedia(id,video,true);
  assert.match(second.notice,/從 4 秒/);
  w.mediaPreview(id,second.preview,true);
  assert.throws(submitVideo,/inspect/);
  const last=w.inspectMedia(id,video,true);
  assert.match(last.notice,/從 8 秒.*片尾/);
  w.mediaPreview(id,last.preview,true);
  assert.ok(submitVideo().userQuestion);
  assert.equal(w.stallReport(id).failedReviews.length,0);
});

test('review wakes a typing client on withdrawal and keeps its draft origin across restarts',async t=>{
  const f=fixture(t),id='run-test'; f.root();
  askReview(f.w,id,'確認？');
  const epoch=coordinatorEpoch(f.w.run(id));
  let close=await startReviewServer(f.w,id,epoch);
  t.after(()=>close());
  const url=new URL(reviewUrl(id,f.w.session));
  const headers={authorization:'Bearer '+url.hash.slice(1),connection:'close'};
  const state=await (await fetch(url.origin+'/state',{headers})).json();
  assert.ok(state.since);
  const poll=fetch(url.origin+'/changes?since='+state.since,{headers,signal:AbortSignal.timeout(3500)});
  await new Promise(resolve=>setTimeout(resolve,100));
  f.w.remindWithdraw(id,'Q1','重做');
  assert.equal((await (await poll).json()).changed,true);
  close();
  close=await startReviewServer(f.w,id,epoch);
  const next=new URL(reviewUrl(id,f.w.session));
  assert.equal(next.origin,url.origin);
  assert.notEqual(next.hash,url.hash);
  assert.equal((await fetch(next.origin+'/state',{headers})).status,403);
  headers.authorization='Bearer '+next.hash.slice(1);
  const fresh=await (await fetch(next.origin+'/state',{headers})).json();
  assert.deepEqual(fresh.questions,[]);
});

test('omitting a source and supplying empty sources both require an independent original',t=>{
  const f=fixture(t),w=f.w,id='run-test';f.root();
  const item=w.add(id,{title:'釐清範圍',requirement:'先查證',reason:'研究',acceptance:['交付出處'],writes:['results'],basis:{sources:[],assumptions:[]}},{requireRoute:true});
  assert.equal(item.basis.unverified,true);
  f.as(f.zhongshu);
  const plan=w.plan(id,item.id,{generation:1,description:'查證',writes:['results']});
  f.as(f.menxia);
  const review={generation:1,kind:'plan-approval',digest:plan.digest,verdict:'approved',evidence:[f.proof],basisReview:'僅限查證'};
  assert.throws(()=>w.review(id,item.id,review),/originalSource/);
  const source='交接記錄第 2 行「先查證」';
  assert.equal(w.review(id,item.id,{...review,originalSource:source}).originalSource,source);
});

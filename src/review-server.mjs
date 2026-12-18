import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { home, atomicJSON } from './session.mjs';
import { coordinatorEpoch, Workflow, fileDigest } from './workflow.mjs';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { displayBrief, actions, pendingQuestions, parts, version, currentFile, reviewType } from './review.mjs';

// Relay rounds use synchronous filesystem and Orca calls. Keep HTTP on its own event loop.
export async function startReviewWorker(session, runId, epoch, onError) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData:{reviewServer:true, session, runId, epoch}, execArgv:[]
  });
  const exit = new Promise(resolve => worker.once('exit', resolve));
  await new Promise((resolve,reject) => {
    worker.once('error', reject);
    worker.once('message', resolve);
    exit.then(() => reject(new Error('審查頁服務啟動失敗')));
  });
  worker.on('error',onError);
  return () => { worker.postMessage('close'); return exit; };
}

const address = id => path.join(home(), 'relay', encodeURIComponent(id) + '.review.json');
export function reviewUrl(id, session, number = '') {
  try {
    const saved = JSON.parse(fs.readFileSync(address(id), 'utf8'));
    if (saved.session !== session) return null;
    process.kill(saved.pid, 0);
    return saved.origin + '/' + (number ? 'Q' + number : '') + '#' + saved.token;
  } catch { return null; }
}
function linkedDelivery(run,report,name,target) {
  const ops=Object.values(run.operations||{}).filter(op=>op.work && Array.isArray(op.result?.files));
  // Attachments use physical paths; evidence may use a directory alias such as /var on macOS.
  function matches(file,physical) {
    if(file===physical) return true;
    if(!file || path.basename(file)!==path.basename(physical)) return false;
    try { return fs.realpathSync(path.dirname(file))===path.dirname(physical); }
    catch { return false; }
  }
  const candidates=ops.filter(op=>op.result.files.some(f=>matches(f.file,target)));
  if(!candidates.length) return false;
  const text=fs.readFileSync(report,'utf8');
  if(![name,name.split('/').map(encodeURIComponent).join('/')].some(ref=>
    [ref,'./'+ref].some(path=>text.includes(']('+path+')') || text.includes(']('+path+'#')))) return false;
  const digest=fileDigest(report);
  const works=new Set(ops.filter(op=>op.result.files.some(f=>matches(f.file,report) && f.digest===digest)).map(op=>op.work));
  const actual=fileDigest(target);
  return candidates.some(op=>works.has(op.work) && op.result.files.some(f=>matches(f.file,target) && f.digest===actual));
}
function view(q) {
  const kind = q.gitJob ? 'git' : q.kind || 'question';
  const expose = a => ({ name:a.name, type:a.type });
  return { number:q.number || 1, title:q.question, at:q.at, blocks:q.blocks, brief:displayBrief(q,kind), revision:version(q), kind, actions:actions[kind],
    withdrawalRequest:q.withdrawalRequest, keepReason:q.keepReason,
    attachment:q.attachment && expose(q.attachment), file:q.file && !q.attachment ? path.basename(q.file) : null,
    items:parts(q).map(row => ({ ...row, files:row.files.map(expose) })) };
}
export async function startReviewServer(workflow, runId, epoch) {
  const token = randomBytes(24).toString('hex');
  const parser = fs.readFileSync(new URL('./vendor/marked/marked.min.js', import.meta.url),'utf8');
  const page = fs.readFileSync(new URL('./review.html', import.meta.url),'utf8').replace('/* MARKED */',()=>parser);
  let origin, host;
  function current() {
    const run = workflow.run(runId);
    if (run.archived || run.movedTo || run.cancelled || run.enabled === false || coordinatorEpoch(run) !== epoch ||
        !workflow.runtime.identity(runId).owner) throw new Error('此連結已失效，請查看最新看板');
    return run;
  }
  const server = http.createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (code,body) => res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(body));
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return json(403,{error:'來源不符'});
      if (req.method === 'GET' && /^\/(Q\d+)?$/.test(req.url)) return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
      if (req.headers.authorization !== 'Bearer ' + token) return json(403,{error:'請使用看板提供的完整連結'});
      if (req.method === 'GET' && req.url === '/state') {
        const run = current();
        const questions = pendingQuestions(run).map(view);
        const pending = new Set(questions.map(q=>q.number));
        return json(200,{runId, questions,
          feedback:(run.feedback || []).filter(e=>pending.has(e.number)).map(({number,at,sentAt})=>({number,at,sentAt}))});
      }
      const file = /^\/file\/(\d+)\/([\w.:-]+)\/(-?\d+)\/(\d+)(?:\/([^/]+))?$/.exec(req.url);
      if (req.method === 'GET' && file) {
        const run = current();
        const q = pendingQuestions(run)
          .find(x=>(x.number||1)===Number(file[1]) && version(x)===file[2]);
        let a = q && (file[3] === '-1' ? q.attachment : parts(q)[Number(file[3])]?.files[Number(file[4])]);
        if (!a || !currentFile(a)) return json(409,{error:'附件已變更，請要求更新版本'});
        if (file[5]) {
          let name;
          try { name = decodeURIComponent(file[5]); }
          catch { return json(400,{error:'連結格式錯誤'}); }
          if (!/\.md$/i.test(a.file) || /[\\:?#\0]/.test(name) ||
              name.split('/').some(part=>!part || part==='.' || part==='..') || !reviewType(name))
            return json(403,{error:'只支援報告目錄內已登記的文件或媒體'});
          const target = path.join(path.dirname(a.file),name);
          // Only serve attachments and digest-verified deliverables already registered for this Run.
          const questions = [...pendingQuestions(run), ...(run.answeredQuestions || []), ...(run.reviewArchive || [])];
          const attached = questions.flatMap(x=>[x.attachment,...parts(x).flatMap(p=>p.files)]).find(x=>x?.file===target);
          if (attached && currentFile(attached) && fs.realpathSync(target)===target) a=attached;
          else {
            const job = questions.flatMap(x=>x.gitJob?.files || []).find(x=>x.file===target);
            if (!fs.existsSync(target) || fs.realpathSync(target)!==target || !fs.statSync(target).isFile() ||
                !(job ? fileDigest(target)===job.digest : linkedDelivery(run,a.file,name,target)))
              return json(409,{error:'未附上這份文件或內容已更新，請太子重新附檔'});
            a={file:target,type:reviewType(target),size:fs.statSync(target).size};
          }
        }
        res.writeHead(200,{'Content-Type':a.type,'Content-Length':a.size});
        const stream = fs.createReadStream(a.file);
        res.on('close',()=>stream.destroy());
        return stream.on('error',()=>res.destroy()).pipe(res);
      }
      if (req.method !== 'POST' || req.url !== '/feedback') return json(404,{error:'無此操作'});
      if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return json(403,{error:'來源不符'});
      let body='';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 256000) return json(413,{error:'請分批送出'});
      }
      const id = workflow.reviewFeedback(runId, epoch, JSON.parse(body));
      let notified = false;
      try { notified = workflow.notifyFeedback(runId, epoch, id); } catch { /* The relay retries the persisted notification. */ }
      json(200,{saved:true,notified});
    } catch (err) {
      if (!res.headersSent) json(409,{error:err.code ? '服務或附件暫時無法讀取，請重新整理' : err.message});
    }
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  host = '127.0.0.1:' + server.address().port;
  origin = 'http://' + host;
  try { atomicJSON(address(runId), { session:workflow.session, pid:process.pid, token, origin }); }
  catch (err) { server.close(); throw err; }
  return () => {
    server.close();
    server.closeAllConnections();
    try {
      if (JSON.parse(fs.readFileSync(address(runId),'utf8')).token === token) fs.unlinkSync(address(runId));
    } catch { /* Already replaced or removed. */ }
  };
}

if (workerData?.reviewServer) {
  const {session,runId,epoch} = workerData;
  const close = await startReviewServer(new Workflow(session),runId,epoch);
  parentPort.once('message',close);
  parentPort.postMessage('ready');
}

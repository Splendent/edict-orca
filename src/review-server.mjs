import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { home, atomicJSON } from './session.mjs';
import { coordinatorEpoch, Workflow, fileDigest } from './workflow.mjs';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { attachment, displayBrief, actions, pendingQuestions, parts, version, currentFile, reviewType } from './review.mjs';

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
// Older questions may mention a result only in prose. Never resolve a client-supplied path.
function inside(root,file) {
  const rel=path.relative(root,file);
  return rel && !path.isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+path.sep);
}
function previewRoot(run,file) {
  if (!run.project) return null;
  try {
    const root=fs.realpathSync(run.project);
    return inside(root,file) ? root : null;
  } catch { return null; }
}
function referenced(run,q) {
  if (!run.project || q.gitJob) return [];
  const root=path.join(run.project,'results');
  const found=new Map();
  const texts=[q.question,q.brief?.background,q.brief?.proposal,...parts(q).flatMap(p=>[p.content,...p.log.map(l=>l.text)])];
  for(const text of texts) for(const [raw] of (text||'').matchAll(/(?:[A-Za-z]:[\\/]|\/)[^\r\n<>"|]*?\.(?:md|html?)(?=$|[\s。，、；）)」】])/gi)) {
    if(found.size>=20 || found.has(raw) || !inside(root,raw) || /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(raw)) continue;
    try {
      const real=fs.realpathSync(run.project);
      const target=path.resolve(real,path.relative(run.project,raw));
      if(!inside(path.join(real,'results'),target) || fs.realpathSync(target)!==target) continue;
      const a=attachment(target);
      if(a) found.set(raw,{...a,raw});
    } catch { /* Keep missing files as plain text. */ }
  }
  return [...found.values()];
}
function view(q,run,previews,refsByVersion) {
  const revision=version(q);
  if(!refsByVersion.has(revision)) refsByVersion.set(revision,referenced(run,q));
  const kind = q.gitJob ? 'git' : q.kind || 'question';
  const expose = a => {
    const file={name:a.name,type:a.type};
    if(a.type==='text/html') {
      let key;
      for(const [id,entry] of previews) if(entry.revision===revision && entry.a.file===a.file) { key=id; break; }
      key ??= randomBytes(20).toString('hex');
      const root=previewRoot(run,a.file);
      const relative=root ? path.relative(root,a.file) : a.name;
      file.preview='/preview/'+key+'/'+relative.split(path.sep).map(encodeURIComponent).join('/');
      previews.set(key,{a,revision:version(q),url:file.preview});
    }
    return file;
  };
  const rows=parts(q).map(row=>({...row,files:row.files.map(expose)}));
  const common=q.attachment && expose(q.attachment);
  const refs=refsByVersion.get(revision).map((a,nRef)=> {
    const index=parts(q).findIndex(p=>p.files.some(f=>f.file===a.file));
    if(q.attachment?.file===a.file) return {raw:a.raw,file:common,index:-1,n:0};
    if(index>=0) {
      const n=parts(q)[index].files.findIndex(f=>f.file===a.file);
      return {raw:a.raw,file:rows[index].files[n],index,n};
    }
    return {raw:a.raw,file:expose(a),index:-2,n:nRef};
  });
  return { number:q.number || 1, title:q.question, at:q.at, blocks:q.blocks, brief:displayBrief(q,kind), execution:q.execution, revision:version(q), kind, actions:actions[kind],
    withdrawalRequest:q.withdrawalRequest, keepReason:q.keepReason,
    attachment:common, refs, file:q.file && !q.attachment ? path.basename(q.file) : null,
    items:rows };
}
export async function startReviewServer(workflow, runId, epoch) {
  const token = randomBytes(24).toString('hex');
  const parser = fs.readFileSync(new URL('./vendor/marked/marked.min.js', import.meta.url),'utf8');
  const page = fs.readFileSync(new URL('./review.html', import.meta.url),'utf8').replace('/* MARKED */',()=>parser);
  let origin, host;
  const previews=new Map(), refsByVersion=new Map();
  function current() {
    const run = workflow.run(runId);
    if (run.archived || run.movedTo || run.cancelled || run.enabled === false || coordinatorEpoch(run) !== epoch ||
        !workflow.runtime.identity(runId).owner) throw new Error('此連結已失效，請查看最新看板');
    return run;
  }
  // Unrelated workflow writes should not make every open review load a full Run.
  const waiting=new Set();
  const changeFile=path.join(home(),'relay',encodeURIComponent(runId)+'.review-change');
  const marker=()=>{
    try { return JSON.parse(fs.readFileSync(changeFile,'utf8')); }
    catch { return '0'; }
  };
  const server = http.createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (code,body) => res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(body));
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return json(403,{error:'來源不符'});
      if (req.method === 'GET' && /^\/(Q\d+)?$/.test(req.url)) return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
      // HTML gets a per-file URL, never the review bearer or same-origin script access.
      const preview=/^\/preview\/([a-f0-9]{40})\/([^?]+)(?:\?.*)?$/.exec(req.url);
      if(req.method==='GET' && preview) {
        const entry=previews.get(preview[1]);
        if(!entry) return json(403,{error:'預覽已失效'});
        const run=current(), {a,revision,url}=entry;
        if(!pendingQuestions(run).some(q=>version(q)===revision) || !currentFile(a))
          return json(409,{error:'附件已變更，請重新整理'});
        res.setHeader('Content-Security-Policy',"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src "+origin+"/preview/"+preview[1]+"/ data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        if(req.url.split('?')[0]===url)
          return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(fs.readFileSync(a.file));
        const name=decodeURIComponent(preview[2]);
        const root=previewRoot(run,a.file);
        if(!root || /[\\:\0]/.test(name) || !reviewType(name)?.startsWith('image/'))
          return json(403,{error:'只提供預覽圖片'});
        const image=path.resolve(root,name);
        if(!(inside(path.join(root,'public','assets'),image) ||
             (inside(path.join(root,'results'),a.file) && inside(path.dirname(a.file),image))) ||
             fs.realpathSync(image)!==image) return json(403,{error:'圖片不在預覽範圍'});
        res.writeHead(200,{'Content-Type':reviewType(image)});
        return fs.createReadStream(image).on('error',()=>res.destroy()).pipe(res);
      }
      if (req.headers.authorization !== 'Bearer ' + token) return json(403,{error:'請使用看板提供的完整連結'});
      if(req.method==='GET' && /^\/changes\?since=[a-f0-9-]+$/.test(req.url)){
        if(req.url!=='/changes?since='+marker())return json(200,{changed:true});
        const done=changed=>{
          waiting.delete(done);
          clearTimeout(timer);
          if(!res.destroyed)json(200,{changed});
        };
        const timer=setTimeout(()=>done(false),20000);
        waiting.add(done);
        res.on('close',()=>{ clearTimeout(timer); waiting.delete(done); });
        return;
      }
      if (req.method === 'GET' && req.url === '/state') {
        const since=marker();
        const run = current();
        const pendingRows=pendingQuestions(run);
        const active=new Set(pendingRows.map(version));
        for(const [id,entry] of previews) if(!active.has(entry.revision)) previews.delete(id);
        for(const key of refsByVersion.keys()) if(!active.has(key)) refsByVersion.delete(key);
        const questions = pendingRows.map(q=>view(q,run,previews,refsByVersion));
        const pending = new Set(questions.map(q=>q.number));
        return json(200,{runId, since, questions,
          feedback:(run.feedback || []).filter(e=>pending.has(e.number)).map(({number,at,sentAt})=>({number,at,sentAt}))});
      }
      const file = /^\/file\/(\d+)\/([\w.:-]+)\/(-?\d+)\/(\d+)(?:\/([^/]+))?$/.exec(req.url);
      if (req.method === 'GET' && file) {
        const run = current();
        const q = pendingQuestions(run)
          .find(x=>(x.number||1)===Number(file[1]) && version(x)===file[2]);
        let a = q && (file[3] === '-1' ? q.attachment : parts(q)[Number(file[3])]?.files[Number(file[4])]);
        if(q && file[3]==='-2') a=refsByVersion.get(version(q))?.[Number(file[4])];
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
        if(a.type==='text/html') return json(403,{error:'請使用隔離預覽'});
        res.writeHead(200,{'Content-Type':a.type,'Content-Length':a.size});
        const stream = fs.createReadStream(a.file);
        res.on('close',()=>stream.destroy());
        return stream.on('error',()=>res.destroy()).pipe(res);
      }
      if (req.method !== 'POST' || req.url !== '/feedback') return json(404,{error:'無此操作'});
      if (req.headers.origin !== origin) return json(403,{error:'來源不符'});
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(req.headers['content-type'] || '')) return json(415,{error:'請使用 UTF-8 JSON'});
      let body='';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 256000) return json(413,{error:'請分批送出'});
      }
      const id = workflow.reviewFeedback(runId, epoch, JSON.parse(body));
      let notified = false;
      try { notified = workflow.notifyFeedback(runId, epoch, id); } catch { /* The relay retries the persisted notification. */ }
      const stale = current().feedback?.find(event => event.id === id)?.stale;
      json(200,{saved:true,notified,...(stale ? {stale:true} : {})});
    } catch (err) {
      if (!res.headersSent) json(409,{error:err.code ? '服務或附件暫時無法讀取，請重新整理' : err.message});
    }
  });
  // Drafts stay in browser storage. Reuse the origin, but never reuse the bearer.
  const portFile=address(runId)+'.port';
  let preferred=0;
  try { preferred=Number(fs.readFileSync(portFile,'utf8')); } catch {}
  const listen=port=>new Promise((resolve,reject)=>{
    function failed(error){server.off('listening',ready);reject(error)}
    function ready(){server.off('error',failed);resolve()}
    server.once('error',failed).once('listening',ready).listen(port,'127.0.0.1');
  });
  try { await listen(Number.isInteger(preferred) && preferred>=1024 && preferred<=65535 ? preferred : 0); }
  catch(error){
    if(!preferred || !['EADDRINUSE','EACCES'].includes(error.code))throw error;
    await listen(0);
  }
  host = '127.0.0.1:' + server.address().port;
  origin = 'http://' + host;
  try {
    atomicJSON(portFile,server.address().port);
    atomicJSON(address(runId), { session:workflow.session, pid:process.pid, token, origin }); }
  catch (err) { server.close(); throw err; }
  let watcher;
  const wake=()=>{for(const done of waiting)done(true)};
  try {
    watcher=fs.watch(path.dirname(changeFile),(_,name)=>{if(!name || name===path.basename(changeFile))wake()});
    watcher.on('error',()=>{watcher.close();wake()});
  } catch { /* The client also checks periodically. */ }
  return () => {
    watcher?.close();
    wake();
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

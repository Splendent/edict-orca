import { Workflow } from './workflow.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, readSession, sessionId } from './session.mjs';
import { NativeRuntime } from './native.mjs';

// A failed identity check must never grant a coordinator the worker's tools.
export function access(session, runtime = new NativeRuntime()) {
  const state = readSession(sessionId(session, {}));
  if (!state?.active) return { role: 'inactive' };
  const run = state.runId;
  if (!run) return { role: 'owner', run: null };
  try {
    const actor = runtime.identity(run);
    return { role: actor.owner ? 'owner' : actor.dispatchId ? 'worker' : 'unknown', run };
  } catch { return { role: 'unknown', run }; }
}

const actions = new Set([
  'remind requests', 'remind link', 'remind resolve',
  'help', 'context', 'board', 'status', 'off', 'update', 'config', 'config set', 'limits',
  'run open', 'run carry', 'run objective', 'team ensure', 'team send', 'team forward',
  'team dismiss', 'team swap', 'team replace', 'work check', 'work add', 'work amend', 'work show',
  'sync', 'revive', 'recover', 'stalls', 'queue list', 'queue cancel', 'queue start',
  'control pause', 'control resume', 'control cancel', 'control restart', 'handoff export', 'handoff cancel',
  'remind ask', 'remind reply', 'remind answer', 'remind reopen', 'remind withdraw', 'remind list', 'remind add', 'remind remove',
  'remind rest', 'remind back', 'remind log', 'remind show',
]);
const withSpec = new Set(['team ensure', 'team send', 'team replace', 'work add', 'work amend']);
const noRun = new Set(['help', 'context', 'status', 'off', 'update', 'config', 'config set', 'limits', 'run open']);

export function coordinate(session, request, runtime = new NativeRuntime(), execute = spawnSync) {
  return coordinateResponse(session, request, runtime, execute).text;
}

export function coordinateResponse(session, request, runtime = new NativeRuntime(), execute = spawnSync) {
  const { role, run } = access(session, runtime);
  if (role !== 'owner') throw new Error('未確認太子身分，請確認 Edict 對話與 Orca 連線');
  return {scope:JSON.stringify([session,run]), text:request.action === 'result' ? '' : invoke(session,request,runtime,execute,run)};
}

function invoke(session, request, runtime, execute, run) {
  const { action, target, options = {}, spec } = request;
  if (action === 'inspect' && run) {
    const result = new Workflow(session,runtime).inspectMedia(run,options.file,true);
    return JSON.stringify({...result,notice:'請用 Read 查看此預覽。'+result.notice});
  }
  if (action === 'guide') {
    if (!['SKILL', 'active', 'workflow', 'scheduling'].includes(target)) throw new Error('請指定 Edict 指引名稱');
    return fs.readFileSync(path.join(ROOT, 'skills/edict', target === 'SKILL' ? 'SKILL.md' : 'references/' + target + '.md'), 'utf8');
  }
  if (action === 'inbox' && run) {
    const batch=runtime.call(['orchestration', 'check', '--run', run, ...(options.all === true ? ['--all'] : [])]);
    if(!options.all && Array.isArray(batch.messages) && !batch.messages.length)
      return JSON.stringify({...batch,quiet:true,next:'無新信件，不必回報查收或等待。'});
    return JSON.stringify(batch);
  }
  if (action === 'reply' && run && /^msg_[\w-]+$/.test(target) && typeof spec?.body === 'string') {
    return JSON.stringify(runtime.call(['orchestration', 'reply', '--id', target, '--run', run, '--body-file', '-'], spec.body));
  }
  if (!actions.has(action)) throw new Error('非太子操作，請交翰林或中書');
  if (action === 'board' && options.brief) throw new Error('本機回覆連結僅供使用者，請改用完整看板');
  const args = action.split(' ');
  if (target !== undefined) {
    if (typeof target !== 'string' || !/^[\w][\w,-]*$/.test(target)) throw new Error('成員或角色格式錯誤');
    args.push(target);
  }
  args.push('--session', session);
  if (!noRun.has(action) && run) args.push('--run', run);
  // Bind identity and spec transport here. The CLI validates each action's remaining flags.
  for (const [key, value] of Object.entries(options)) {
    if (!/^[a-z][a-z-]*$/.test(key) || ['run', 'session', 'spec-file', 'import-config', 'project'].includes(key)) {
      throw new Error('不允許覆寫參數 ' + key);
    }
    if (value === true) args.push('--' + key);
    else if (typeof value === 'string') args.push('--' + key + '=' + value);
    else throw new Error('參數需為字串或 true');
  }
  if (withSpec.has(action) || (spec && ['work check', 'remind ask', 'remind reply', 'remind link', 'remind resolve'].includes(action))) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('請提供 spec 物件');
    args.push('--spec-file', '-');
  }
  const result = execute(process.execPath, [path.join(ROOT, 'bin/edict.mjs'), ...args], {
    input: JSON.stringify(spec), encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || '操作結果未確認，請勿重送');
  return result.stdout;
}

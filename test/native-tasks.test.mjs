import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeRuntime, nativeArgs } from '../src/native.mjs';
import { taskTitle } from '../src/workflow.mjs';

// Row shape recorded from a live Run's `orca orchestration task-list --run <id> --json --full` (spec shortened).
const RECORDED = { id: 'task_6b0b067c1615', run_id: 'run_196d0722f532', parent_id: null, created_by_terminal_handle: 'term_1d544a38',
  task_title: '中書令｜協調與交接｜←太子｜97e16aa5', display_name: '中書令｜協調與交接｜←太子｜97e16aa5', spec: '# Edict 中書令' };

test('tasks reads the title from the full record Orca returns', () => {
  const runtime = new NativeRuntime();
  runtime.call = (args, input, options) => {
    assert.deepEqual(args, ['orchestration', 'task-list', '--run', 'run-x']);
    assert.deepEqual(options, { full: false });
    return { tasks: [RECORDED, { id: 'task_2', status: 'completed', title: 'concise view' }] };
  };
  assert.deepEqual(runtime.tasks('run-x'), [{ id: 'task_6b0b067c1615', title: '中書令｜協調與交接｜←太子｜97e16aa5' }, { id: 'task_2', title: 'concise view' }]);
  runtime.call = () => ({ ok: true });
  assert.throws(() => runtime.tasks('run-x'), /缺少任務清單/);
});

test('task titles fit Orca 80-character cut and always keep the member tag at the end', () => {
  const id = 'f24abcde-1111-2222-3333-444455556666';
  const long = taskTitle(`兵部郎中｜W-012 ${'x'.repeat(120)}｜←兵部尚書｜f24abcde`, id);
  assert.equal(long.length, 80);
  assert.ok(long.endsWith('｜f24abcde'));
  assert.equal(taskTitle('中書令｜協調與交接｜←太子｜f24abcde', id), '中書令｜協調與交接｜←太子｜f24abcde');
});

test('the task list is read in the concise view; every other orchestration call stays full', () => {
  assert.deepEqual(nativeArgs(['orchestration', 'task-list', '--run', 'r'], false), ['orchestration', 'task-list', '--run', 'r', '--json']);
  assert.deepEqual(nativeArgs(['orchestration', 'worker-list', '--run', 'r']), ['orchestration', 'worker-list', '--run', 'r', '--json', '--full']);
});

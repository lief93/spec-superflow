const test = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('./extension');

function setup() {
  const calls = [];
  const subscriptions = [];
  let tool;
  const vscode = {
    lm: {
      registerTool(name, impl) {
        assert.equal(name, require('./package.json').contributes.languageModelTools[0].name);
        tool = impl;
        return { dispose() {} };
      },
      async invokeTool(...args) {
        calls.push(args);
        return 'native result';
      }
    }
  };
  activate({ subscriptions }, vscode);
  assert.equal(subscriptions.length, 1);
  return { tool, calls };
}

test('forwards a full list and only the current invocation context on each call', async () => {
  const { tool, calls } = setup();
  const cancellation = { isCancellationRequested: false };
  const first = {}, second = {};
  const tasks = [{ id: 1, title: '修复日期切换', status: 'in-progress' },
                 { id: 2, title: '真机验证', status: 'not-started' }];
  for (const [token, todoList] of [[first, tasks], [second, [{ id: 1, title: '构建', status: 'completed' }]], [first, []]]) {
    const input = { todoList, operation: 'read', chatSessionResource: 'wrong-session' };
    assert.equal(await tool.invoke({ input, toolInvocationToken: token }, cancellation), 'native result');
    const [name, options, signal] = calls.at(-1);
    assert.equal(name, 'manage_todo_list');
    assert.equal(options.toolInvocationToken, token);
    assert.deepEqual(options.input, { todoList });
    assert.equal(signal, cancellation);
  }
  assert.equal(calls.length, 3);
});

test('never writes without a session or with malformed items', async () => {
  const { tool, calls } = setup();
  await assert.rejects(tool.invoke({ input: { todoList: [] } }), /session/i);
  const item = { id: 1, title: '验证', status: 'completed' };
  for (const todoList of [null, [item, item], [null], [{ ...item, title: ' ' }], [{ ...item, status: 'done' }]]) {
    await assert.rejects(tool.invoke({ input: { todoList }, toolInvocationToken: {} }), /todo/i);
  }
  assert.equal(calls.length, 0);
});

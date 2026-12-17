const statuses = new Set(['not-started', 'in-progress', 'completed']);

exports.activate = function activate(context, vscode = require('vscode')) {
  context.subscriptions.push(vscode.lm.registerTool('sfTodo', {
    async invoke({ input, toolInvocationToken }, cancellation) {
      if (!toolInvocationToken) throw new Error('A current chat session is required.');
      if (!Array.isArray(input?.todoList)) throw new Error('Expected a todo list.');

      const ids = new Set();
      const todoList = input.todoList.map(item => {
        const { id, title, status } = item ?? {};
        if (!Number.isSafeInteger(id) || id < 1 || ids.has(id) ||
            typeof title !== 'string' || !title.trim() || !statuses.has(status)) {
          throw new Error('Invalid todo item or duplicate ID.');
        }
        ids.add(id);
        return { id, title, status };
      });
      return vscode.lm.invokeTool('manage_todo_list', {
        toolInvocationToken, input: { todoList }
      }, cancellation);
    }
  }));
};

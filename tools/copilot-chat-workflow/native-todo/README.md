# Spec Superflow Native Todo

在 VS Code 桌面版的普通 Copilot 聊天中提供 `sfTodo`。它将完整待办列表和本次调用的会话上下文交给内置工具 `manage_todo_list`。不监听聊天、不自行持久化、不调用网络、不修改权限。这里只提供进度控件的调用能力，任务拆分与更新时机仍由 Agent 决定。

## 仅从源码离线构建

前提：VS Code 1.150.x、Node.js 18 或更高版本、Windows 自带的 tar.exe（bsdtar）或 macOS/Linux 的 zip 命令。解压源码后，在含有本 README 的目录运行：

```sh
node --test extension.test.js
node build.mjs
```

使用 JavaScript 源码，无需 TypeScript 编译、npm install、vsce 或下载预构建扩展。构建在本目录生成 `sf-native-todo-0.1.0.vsix`。只打包 package.json、extension.js、README.md 和两份 VSIX 格式描述文件。

## 安装和验证

1. 按公司审批流程使用本地构建产物。若要求签名或限制扩展，请交由管理员审核；不要关闭安全策略。扩展 ID 为 `spec-superflow.sf-native-todo`。
2. 在 VS Code 的扩展面板点击「…」→「从 VSIX 安装」，选择自行构建的文件，按提示重新加载窗口。无需修改工作流安装脚本。
3. 在 Copilot 点击普通「＋」，选 Spec Superflow。示例：「请在原生待办面板显示三项：确认需求已完成、实现中、验证未开始。只更新进度。」再发「实现完成，开始验证」，展开输入框上方的 Todos 核对状态。数字代表当前步骤，不是完成数。
4. 如果未出现控件，可明确要求用 `sfTodo` 更新待办，确认当前配置文件已启用本扩展、原生控件未隐藏且公司允许扩展工具。SQL 记录和聊天文字都不是原生控件。卸载只需在扩展面板卸载上述 ID。

工具接收 `{ "todoList": [{ "id": 1, "title": "实现", "status": "in-progress" }] }`。每次传完整列表，编号为不重复的正整数，状态为 `not-started`、`in-progress` 或 `completed`。空列表清空当前会话的待办。原生控件是单层列表；未提供多级树或额外界面。内置工具 ID 可能随 VS Code 版本变化。

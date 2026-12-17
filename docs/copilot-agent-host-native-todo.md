# Copilot 新会话如何获得原生待办工具

范围：VS Code 1.150.0 的 `agent-host-copilotcli`，不含 Local。未另外标注的源码锚点可在安装包的 `Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js` 搜索。结论限于此版本。

**结论：可以保留普通「＋」。** 在扩展开发宿主中，普通扩展注册一个仅负责转交当前会话待办的工具，已能让 Spec Superflow 首轮创建并在续聊中更新 VS Code 自带的待办控件。无需替代入口。未安装正式扩展，未验证企业内网策略。

**普通新会话**：未找到只改 Agent 声明、用户设置或用户工具集就能加入原生待办工具的入口。注册 ID 是 `manage_todo_list`，模型看到的名称是 `todo`（锚点：`toolReferenceName:"todo"`、`ManageTodoListTool: Invoking`）。

- `activeClient` 分别收集 Agent 定制和客户端工具。默认工具来自启用且未弃用的工具集；`workbench.contrib.chat.clientToolSets` 的成员未列出 `todo`。Agent 的 `tools:` 并不向此处注册工具（`_getClientTools`、`this._customAgents.read`）。
- `.toolsets.jsonc` 创建的用户工具集被标为 `deprecated:!0`，上述收集逻辑会跳过它。`chat.agentHost.toolSetEnablement` 是内部存储的启用状态，不是添加成员的设置（`user/${p.resource.toString()}`、`setToolSetEnabled`）。[安装脚本](../tools/copilot-chat-workflow/install.mjs) 的 `installIntoRoot` 复制 Agent 文件，`ensureVsCodeSettings` 配置发现路径、开关和终端规则，均未注入会话工具。
- 普通扩展通过 `languageModelTools` 自动成组的是自己注册的工具，重复 ID 会被拒绝（`synthetic-toolset:`、`registerToolData`）。能按名称引用既有工具的 `languageModelToolSets` 受 `contribLanguageModelToolSets` 提案权限限制。下述实测采用普通扩展转调，写入依赖真实会话上下文（`_executeClientTool`、`Error: No session resource available`）。

**指定首条请求**：本机已观察到调用 `workbench.action.chat.openNewSessionSidebar.agent-host-copilotcli`，传入 `{prompt: "实际请求", sessionToolIds: ["manage_todo_list"]}` 后，模型可调用 `todo`，并出现原生待办组件。这是单次会话入口，不改变默认新建行为，也不保证模型会调用。

命令先 `setSessionTools`，再解析并发送 `prompt`。省略该字段会在 `s.match(cQt)` 处异常并执行 `clearSessionTools`；空字符串仍进入 `sendRequest`，且 `agentIdSilent` 会绕过首层空消息检查（`Rejected empty message`）。因此不能据此认定支持“只打开空白输入框并预装工具”。

## 实测：2026-12-17

隔离工作区，Copilot、Interactive、Manual permissions。用聊天界面和本机 Copilot 会话的 `events.jsonl` 交叉验证；不以模型自述或 SQL 写入为通过依据。

| 入口 | 实际观察 |
| --- | --- |
| 普通「＋」选测试 Agent（TDL-73） | `subagent.selected` 确认选择了同时声明 `todo`、`vscode/todo`、`manage_todo_list` 的 Agent。该轮 `session.tool_baseline` 中没有 `todo`，也没有原生控件。 |
| 专用命令传空字符串 | 界面进入发送状态，随后报错 `Auto couldn't pick a model: there's no earlier message to route on.`，不是空白待命。 |
| 专用命令带真实首条消息（TDL-71） | 工具清单出现延迟加载的 `todo`，搜索后调用成功，界面显示三项待办，当前为「开发功能」(2/3)。首轮没有选中 Spec Superflow 的事件，不能据此认定首轮已按该工作流执行。 |
| 切走后重新打开 TDL-71，直接在普通输入框续聊（TDL-74） | 此时已明确选中 Spec Superflow。工具清单仍含 `todo`，调用成功。原生列表中「开发功能」变为已完成，「运行验证」变为进行中 (3/3)。未测试重启编辑器后是否保留。 |

## 普通「＋」配合临时扩展的实测

在空 Git 工作区通过 `--extensionDevelopmentPath` 加载本地探针，不安装 VSIX，不改权限。两次都点击原生 New Chat；事件记录均为首条用户消息前已有 `subagent.selected: Spec Superflow`，且 `session.tool_baseline` 里出现延迟加载的 `sfTodoProbe`。测试工具只接受三个固定名称，转交当前调用令牌，未自行绘制控件或写数据库。

| 测试 | 事件与实际界面 |
| --- | --- |
| TDL-75，首轮指定探针 | `tool_search_tool` 后 `sfTodoProbe` 成功。展开 `Chat Todo List`：需求确认已完成、开发功能进行中、运行验证未开始 (2/3)。 |
| TDL-76，同一会话中文续聊 | 未指定工具名，直接调用探针成功。原列表中开发功能变为已完成、运行验证变为进行中 (3/3)。 |
| TDL-77，另一普通新会话 | 首条中文请求只说在原生待办面板列出三步，未指定工具名或参数。搜索并调用成功，需求确认进行中，另外两项未开始 (1/3)。切回首个会话仍显示运行验证 (3/3)。 |

证据为本机上述三条消息对应的 Copilot `events.jsonl` 中 `tool.execution_start` / `tool.execution_complete` 和 VS Code 实际控件。三轮均未使用 SQL。此次仅验证显式要求管理进度时工具可发现、可写入和会话间隔离；不代表任意业务任务都会自动调用，也未验证原生多级树、重启恢复或企业部署。

## 源码版验证

[独立扩展源码和内网构建步骤](../tools/copilot-chat-workflow/native-todo/README.md)已保留。0.1.0 通过从纯源码解压离线构建、单元测试和 VS Code 隔离安装。用安装产物启动开发宿主，普通「＋」首轮选中 Spec Superflow，TDL-81 未指名工具，事件依次为工具搜索、`sfTodo` 成功，原生 `Chat Todo List` 显示四个不同于探针的任务，第二项进行中。未向日常配置安装，未测试公司策略。

## 安装器建议

暂不更改默认「＋」、快捷键或权限。`chat.tools.todos.showWidget` 只控制渲染（`renderChatTodoListWidget`），不能补齐缺失的工具。现有 [Agent 约定](../tools/copilot-chat-workflow/agents/spec-superflow.agent.md) 已优先使用专用待办工具；无工具时保留聊天中的两层进度，不能把会话 SQL 当成界面更新。

优先验证企业允许的本地 VSIX，而非专用入口。[安装脚本](../tools/copilot-chat-workflow/install.mjs) 当前的 `configureVscode` 分支只配置设置，尚无扩展安装步骤。可在该分支检查扩展 ID 和版本，按需安装获准的随包 VSIX，卸载只处理本流程安装的副本。不要拦截回车、全局改键或发送占位请求。若扩展被策略禁用，保留既有回退。正式接入前用真实多步骤业务请求验证无需用户提及待办也能自动更新；控制原生列表中阶段与当前细项的呈现，不把单层列表当作原生嵌套树。

## 扩展调用链

**静态检查未发现禁止普通扩展转调原生待办的规则。** 安装包 `out/vscode-dts/vscode.d.ts:21051–21091,21355–21368` 明确允许工具调用另一工具并原样转交收到的 `toolInvocationToken`。公开的是转调机制，不是原生工具 ID 或 Copilot 一定提供令牌的保证；未找到更直接的公开待办写入或会话注入 API。

- 在 `contributes.languageModelTools` 声明自有的 `name`、`displayName`、`modelDescription`，提供输入结构并显式设置唯一的 `toolReferenceName`。激活时用同一 `name` 调用 `vscode.lm.registerTool`，无需声明提案工具集。Agent Host 按引用名解析工具；可用性还受 `chat.extensionTools.enabled`、Agent 模式及 `chat.mcp.access` 企业策略影响（工作台：`_resolveClientTool`、`isPermitted`、`_isMcpDisabledByPolicy`）。
- 在代理工具的 `invoke(options, token)` 中确认有会话令牌且 `lm.tools` 可见目标后，调用 `vscode.lm.invokeTool('manage_todo_list', {toolInvocationToken: options.toolInvocationToken, input: {todoList}}, token)`，传完整列表。扩展宿主 `out/vs/workbench/api/node/extensionHostProcess.js` 的 `$invokeTool` 会转交上下文；`Invalid tool:` 私有权限检查针对两个编辑工具，不含待办。
- 无上下文时客户端工具仍可能执行，原生写入却需要会话；请求取消或结束也会阻止调用。应检查同一会话的控件是否更新，不能只凭代理返回成功判断（工作台：`_clientToolRequiresChatContext`、`Ignoring tool`、`handleWriteOperation`、`chatTodoListService.setTodos`）。

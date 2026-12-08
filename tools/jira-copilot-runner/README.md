# Jira Copilot Runner — Route 1 POC (`vscode.lm` Headless Agent Loop)

最小可运行验证扩展：用 VS Code 官方 `vscode.lm.selectChatModels({ vendor: 'copilot' })` + Tool Calling，在后台无弹窗执行 Jira 任务。

## 2 步本地实测

### 1. 用 Extension Development Host 启动 VS Code
```bash
"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
  --extensionDevelopmentPath=/Users/lief123/.gemini/antigravity/scratch/jira-copilot-runner \
  /Users/lief123/.gemini/antigravity/scratch/compose-figma-experiment
```
> 前提：VS Code 里已安装并登录 **GitHub Copilot Chat** 扩展。首次调用会弹一次官方授权提示，点「Allow」即可。

### 2. 测试两种触发方式
- **方式 A（1 秒冒烟测试）**：在命令面板 (`Cmd+Shift+P`) 运行：
  `Jira Copilot Runner: Smoke Test (vscode.lm + Tool Calling)`
  扩展会在后台让 Copilot 自动调用 `write_file` → `read_file`，在 `Output -> Jira Copilot Runner` 里打印完整 Tool Calling 循环日志，全程零 Chat 窗口、零终端弹窗。
- **方式 B（模拟 Jira 指派 Webhook）**：
  1. 命令面板运行 `Jira Copilot Runner: Start Local Jira Webhook (port 43111)`；
  2. 终端发一条模拟 Jira 指派请求：
     ```bash
     curl -X POST http://127.0.0.1:43111/jira-webhook \
       -H 'Content-Type: application/json' \
       -d '{"issueKey":"DEMO-101","summary":"Create hello note","description":"Write a file demo_101.txt with content Jira-101 done, then verify with read_file."}'
     ```

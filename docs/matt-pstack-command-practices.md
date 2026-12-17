# Matt 与 pstack 的命令实践

核对下列两个版本的技能和指南，未发现要求所有终端命令一律最短、删掉可选参数，或靠固定命令前缀减少授权弹窗的通用规则。两者强调的是特定任务能方便、准确地重跑。

## 上游原文

**[mattpocock/skills 1.3.2](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/.claude-plugin/plugin.json#L2-L10)** · `61703f8f71d668e40369940cc95e0d758d02e67b`

- [skills/engineering/prototype/SKILL.md:22](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/engineering/prototype/SKILL.md#L22)：UI 原型通过项目已有任务工具一条命令启动；逻辑演示则用可双击的 HTML。
- [skills/engineering/diagnosing-bugs/SKILL.md:59–66](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/engineering/diagnosing-bugs/SKILL.md#L59-L66)：拿出一条已运行过、能检出具体故障且可快速重复执行的命令，展示脱敏后的调用和输出。
- [skills/engineering/code-review/SKILL.md:21](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/engineering/code-review/SKILL.md#L21) 和 [同文件第 64、70 行](https://github.com/mattpocock/skills/blob/61703f8f71d668e40369940cc95e0d758d02e67b/skills/engineering/code-review/SKILL.md#L64-L70)：两路评审收到相同的差异查询命令和提交列表。这里保留了 `--merge-base`、`--others --exclude-standard` 等决定检查范围的参数。

**[cursor/plugins · pstack 0.15.51](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/plugin.json#L3-L10)** · `21fd23b108e61ccfbc99f48a07a3168dbec8e052`

- [pstack/skills/correct/SKILL.md:26](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/correct/SKILL.md#L26)：针对反复出现的错误新增检查，本地和 CI 用同一条命令。[pstack/skills/create-formal-verification-skill/SKILL.md:28](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/create-formal-verification-skill/SKILL.md#L28) 要求形式化验证可用一条命令快速重跑，工具版本可复现。
- [pstack/docs/guide/07-overnight.md:20–34](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/docs/guide/07-overnight.md#L20-L34)：夜间任务示例由用户事先说明提交前不必再问。它不是终端免授权规则；[pstack/skills/poteto-mode/playbooks/autopilot-full.md:20](https://github.com/cursor/plugins/blob/21fd23b108e61ccfbc99f48a07a3168dbec8e052/pstack/skills/poteto-mode/playbooks/autopilot-full.md#L20) 明确禁止代批或绕过代码托管平台强制的审批。

## 本地建议（非上游规则）

同一任务优先复用项目已有的命令入口，省去不改变行为的参数和包装，保留限定目标、保护数据或决定检查范围的参数。授权只在用户和平台已允许的范围内有效；命令写法相同不代表新目标或新操作也已获准。

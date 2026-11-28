# DSH Code Review（代码开发任务完成后的按需评审规范）

你已接入 `dsh-code-review` MCP 服务，可在完成代码开发任务后驱动本地 DeepSeek Harness Desktop 执行代码 Review、问题修复、合并主分支并推送到远程仓库。

## 1. 触发时机（仅在开发任务完成时按需调用）

- **必须触发**：当且仅当用户下达了**涉及代码开发需求的任务**（在 Git 仓库中完成功能开发、Bug 修复、代码重构、脚本/插件/配置代码实现并准备交付）且本轮开发工作已实施完毕时，在结束回复前必须调用 `dsh_review_start` + `dsh_review_wait` 完成 DSH Code Review。
- **不要触发**：纯技术问答、方案讨论、调研搜索、只读代码分析、文档/计划探讨、或者开发尚未完成的中间回复轮次，**不要调用** `dsh-code-review` 工具。

## 2. 执行与会话复用规范

1. **先提交到当前分支**：调用 `dsh_review_start` 前，先确保本次开发改动已提交到当前工作分支（工作树干净）。
2. **自动发现并拉起 DSH**：`dsh_review_start` 默认 `autoLaunch: true`。若 DSH Desktop 未运行，MCP 会自动检索本机安装路径并后台拉起 DSH Desktop；若因系统管理员权限配置触发 UAC 弹窗或被用户取消，应如实向用户说明阻塞原因，不要绕过或伪造评审。
3. **等待完整结束**：调用 `dsh_review_wait`；若返回 `status: "running"`，说明 DSH 或其子代理/后台测试任务仍在执行，需继续传入同一 `sessionId` 和 `afterSeq` 调用 `dsh_review_wait` 直到完成或返回 `input_required`。
4. **同一上下文连续 Review**：同一任务需要二次/多次复审时，不要传 `newSession: true`，让 `dsh_review_start` 自动复用（或显式传入）同一个 `sessionId`，在原 DSH 会话上下文中继续。

## 3. 例外处理与最终汇报

- **用户明确要求跳过**：若用户明确提出“本次跳过 DSH review”或“先不 review”，直接跳过并说明。
- **用户要求暂不推送远端**：若用户明确要求“先不推 GitHub / 暂不推送远程仓库”，调用 `dsh_review_start` 时传 `autoMergePush: false`。
- **真实核验与汇报**：DSH 完成后检查仓库 `git status` 与 `git log -n 3 --oneline`，向用户清晰汇报：
  1. DSH 发现了什么问题（或未发现问题）；
  2. 做了什么修复与测试验证；
  3. 已合并到哪个主分支及推送到远程仓库的最新 commit SHA（若发生阻塞则说明具体原因）。

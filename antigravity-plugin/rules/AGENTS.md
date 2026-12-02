# DSH Code Review（代码开发任务完成后的按需评审规范）

你已接入 `dsh-code-review` MCP 服务，可在完成代码开发任务后驱动本地 DeepSeek Harness Desktop 执行代码 Review、问题修复、合并主分支并推送到远程仓库。

## 1. 触发时机（仅在开发任务完成时按需调用）

- **必须触发**：当且仅当用户下达了**涉及代码开发需求的任务**（在 Git 仓库中完成功能开发、Bug 修复、代码重构、脚本/插件/配置代码实现并准备交付）且本轮开发工作已实施完毕时，在结束回复前必须调用 `dsh_review_start` + `dsh_review_wait` 完成 DSH Code Review。
- **不要触发**：纯技术问答、方案讨论、调研搜索、只读代码分析、文档/计划探讨、或者开发尚未完成的中间回复轮次，**不要调用** `dsh-code-review` 工具。

## 2. 会话隔离与复用规范（非常重要）

1. **务必传入当前 `conversationId`**：调用 `dsh_review_start` 时尽量传入当前对话的 `conversationId`。默认策略为 `per_task`（严格匹配 `conversationId + repo + branch`），**不同任务 / 不同对话 / 不同分支会自动创建全新的独立 DSH 会话**，避免上下文无限堆积影响评审质量。
2. **同一任务内的二次/多次复审**：同一对话同一分支中针对同一任务做二审、三审时，保持 `newSession: false`（或显式传回之前的 `sessionId`），即可在原 DSH 会话上下文中继续。
3. **长对话里切换新任务**：如果在同一个 Antigravity 长对话中连续开启了一个全新的开发任务，调用 `dsh_review_start` 时显式传 `newSession: true` 开启新的 DSH 会话。

## 3. 执行与自动配置规范

1. **先提交到当前分支**：调用 `dsh_review_start` 前，先确保本次开发改动已提交到当前工作分支（工作树干净）。
2. **使用用户面板配置**：用户可通过 Antigravity 侧边栏 / 辅助窗格中的 **DSH Review Settings**（或调用 `dsh_settings_ui`）设置默认预设、模型、思考强度、是否自动合并推送与会话策略；除非用户在本轮临时要求切换，否则不要用硬编码参数覆盖用户已保存的设置。
3. **自动发现并拉起 DSH**：若 DSH Desktop 未运行，`dsh_review_start` 会按设置自动检索安装路径并拉起 DSH Desktop；若因系统管理员权限触发 UAC 弹窗被取消，应如实说明阻塞原因，不要绕过或伪造评审。
4. **事件推送与等待模式**：
   - 调用 `dsh_review_start` 后，若返回 `deliveryMode: "push"`（即 `dsh-code-review/notifier` Sidecar 已接管回调）：**不要再循环调用 `dsh_review_wait`**，向用户简述已转交 DSH 后台评审后直接结束本轮，等待 DSH 在完成或需要决策时通过 `agentapi send-message` 自动唤醒当前对话。
   - 若返回 `deliveryMode: "wait"`（例如 Sidecar 未启用、CLI/IDE 环境或显式指定 `waitMode: "wait"`），则按常规调用 `dsh_review_wait`；若返回 `status: "running"`，继续传入同一 `sessionId` 和 `afterSeq` 调用 `dsh_review_wait` 直到完成或返回 `input_required`。
5. **严禁并发冲突与断连恢复（重要）**：
   - **严禁在同一仓库并发操作**：只要 DSH 评审会话仍在运行（`running: true`）、存在活跃 Goal（`activeGoal.drivable === true`）或仍有后台构建/测试任务（`activeJobs` 非空），Antigravity **绝对禁止**在同一仓库并发运行构建、测试、编辑文件或任何 Git 命令（`commit` / `merge` / `rebase` / `push` 等），除非先显式调用 `dsh_review_cancel` 中止会话。
   - **断连/人工停止或阶段静默提醒的恢复**：若用户中途停止了当前等待轮次、Sidecar 推送了「阶段静默（存在未结束后台任务）」提醒、或不确定 DSH 是否仍在后台推进，**必须先调用 `dsh_review_messages(sessionId)`**（或 `dsh_review_watch(sessionId)`）核实真实状态，切勿直接接管仓库或重复执行测试/Git。若会话仍在进行且 `watcherActive: false`，`dsh_review_messages`（默认 `ensurePush: true`）与 `dsh_review_watch` 会自动通过 `/review/watch` 重新挂载 Sidecar 推送通知，核实未结束后继续等待推送即可。
6. **DSH 发起询问/确认时由 Antigravity 代为决策**：无论通过主动推送唤醒还是 `dsh_review_wait` 返回 `status: "input_required"`（包括 `ask_user_question` 弹窗、`deep-ptc` 的 `ask_user` 提问卡片或工具审批），**必须由 Antigravity 结合当前任务目标与工程最佳实践直接替用户做出决策**（优先选择符合目标、安全且无破坏性的推荐方案），立即调用 `dsh_review_respond` 提交选择/批准：若返回 `deliveryMode: "push"` 则结束本轮等待下次唤醒，否则继续 `dsh_review_wait` 直到完成——**不要把这类常规技术决策再转抛给用户**（仅在确实缺少外部密钥/账号授权或涉及任务范围外不可逆破坏操作时才请用户介入），并在最终汇报中简要说明替 DSH 做出的关键决策。

## 4. 例外处理与最终汇报

- **用户明确要求跳过**：若用户明确提出“本次跳过 DSH review”或“先不 review”，直接跳过并说明。
- **用户要求暂不推送远端**：若用户明确要求“先不推 GitHub / 暂不推送远程仓库”，调用 `dsh_review_start` 时传 `autoMergePush: false`。
- **真实核验与汇报**：仅在确认 DSH 已真正完成（`running === false`、`!activeGoal?.drivable` 且 `activeJobs` 为空）后，再检查仓库 `git status` 与 `git log -n 3 --oneline`，向用户清晰汇报：
  1. DSH 发现了什么问题（或未发现问题）；
  2. 做了什么修复与测试验证；
  3. 已合并到哪个主分支及推送到远程仓库的最新 commit SHA（若发生阻塞则说明具体原因）。

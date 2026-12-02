# antigravity-dsh-bridge

> **给 Antigravity 发送下面这段话即可自动装好本项目的 Antigravity MCP 插件与 DeepSeek Harness Desktop 插件：**
>
> `请克隆或下载 https://github.com/Asheblog/antigravity-dsh-bridge.git ，运行其中的 node ./scripts/install.mjs 为我同时安装 Antigravity MCP 插件（dsh-code-review）和 DeepSeek Harness Desktop 插件（antigravity-dsh-bridge），安装完成后运行测试验证并在最后提醒我重载 DeepSeek Harness Desktop；如我后续需要调整评审模型和思考强度，顺便告诉我怎么打开 Antigravity 里的 DSH Review Settings 设置面板。`

> [!IMPORTANT]
> **切勿只在 DeepSeek Harness（或插件市场）内单方安装本插件。**
> 单独安装 DSH 侧插件不会产生任何效果，因为驱动端位于 Antigravity 的 MCP Server 与全局规则中。请使用上方的一句话交给 Antigravity 自动完成双端安装。

---

## 作用与核心特性

本仓库包含配套的两端组件，用于让 **Antigravity** 在完成代码开发任务后，**按需**自动请求本地运行的 **DeepSeek Harness Desktop (DSH)** 执行深度 Code Review、自动修复问题、合并到默认主分支并推送远端仓库：

1. **Antigravity 原生设置界面（`DSH Review Settings`）**：
   - 安装后可在 Antigravity 左侧栏 / 辅助窗格 `+` 菜单直接打开 **DSH Review Settings**（或直接让 Antigravity 调用 `dsh_settings_ui`）。
   - 动态拉取你本地 DSH 里已配置的全部 **Agent 预设**、**Provider / 模型**、对应模型支持的 **思考强度档位**（如 `xhigh` / `high` / `medium`）以及 **权限预设**，保存后**仅作用于评审会话**，不覆盖 DSH UI 全局默认模型。
   - 支持在界面中一键探测状态 / 拉起 DSH Desktop，以及查看和解绑历史评审会话。
2. **按任务严格隔离会话，同任务复审才续接**：
   - 默认采用 `per_task` 策略（按 `Antigravity 对话 ID + 仓库 + 分支` 精准隔离）：同一工作区的**不同任务、不同对话或不同分支会自动开启全新的 DSH 会话**，避免上下文过长拉低评审质量；只有同一任务内的二次复审才会复用原 DSH 会话。
   - 可在设置面板切换 `per_task` / `per_branch` / `always_new`。
3. **按需触发，零日常打扰**：
   - 不使用每轮都会触发的强制 Hook，仅在完成实际代码开发/修复/重构任务后按需触发；纯问答、调研、只读分析不触发。
4. **100% 复用 DSH Desktop 真实环境**：
   - 会话直接创建/运行在 DSH Desktop 对应项目工作区下（与左侧侧边栏工作区对齐，可随时点开实时旁观或中途接管），天然沿用你配好的预设（如 `deep-ptc`）、Plugins、Skills、MCP 与子代理。
5. **事件驱动主动推送（零轮询、抗热重载）+ 自动发现拉起 + 自动代决策**：
   - **Sidecar 事件推送唤醒**：插件内置 `dsh-code-review/notifier` Sidecar。发起评审时注册回环回调地址后即可结束等待轮次，无需 `dsh_review_wait` 循环阻塞或反复重传上下文；DSH 任务完成或遇到交互确认时，直接通过 `agentapi send-message` 自动唤醒原 Antigravity 对话（在 CLI / IDE 等未开启 Sidecar 的环境下自动降级为 `dsh_review_wait`）。
   - **断连与热重载容错**：Bridge 在首次发送前把事件写入 `~/.dsh/state/antigravity-bridge/watchers.json`，重载后补推同一事件。投递失败时会重读 `sidecar-endpoint.json`；快速重试仍失败则进入待投递队列，退避从 5 秒起、最长 60 秒，最多保留 15 分钟。探活可以提前唤醒一次等待中的重试，持续探活不会跳过退避窗口。
   - **未收到推送或中途打断时**：检查 Bridge 的 `~/.dsh/state/antigravity-bridge/bridge.log` 及 notifier 的结构化日志；在确认前切勿并发运行同仓库构建、测试或 Git 操作，优先调用 `dsh_review_messages`（支持自动重挂推送）或 `dsh_review_watch` 恢复 Sidecar 推送，必要时再使用 `dsh_review_wait` 继续等待。
   - **Goal 模式 / `goal_wait_for_job` 感知与防冲突推送重挂（v0.5.4）**：Bridge 结算时会优先检查 DSH Goal 驱动状态（`activeGoal.drivable`）及 `goal_wait_for_job` 正在等待的后台任务，并在主代理尚未输出终态结论前将 `activeJobs` 宽限期延长至 10 分钟、持续追踪任务活跃度，避免 Goal 轮次切换或长耗时测试期间误报 `completed`。若推送唤醒时仍携带未结束 `activeJobs`，Sidecar 会改发「阶段静默（存在未结束后台任务）」提醒而非误报完成；若 watcher 曾脱落（`watcherActive: false`），`dsh_review_messages` / `dsh_review_watch` 会自动通过 `/review/watch` 重新挂载推送并阻止并发冲突操作。
   - **修复残留子代理/后台服务卡死**：仅等待真正运行中的子代理（不被空闲驻留的子代理阻塞），并在主代理已输出最终结论且后台测试/服务进程超过宽限期仍未退出时自动结算完成。
   - **自动拉起与自主决策**：DSH 未启动时自动发现安装位置并拉起；若 DSH 弹出 `ask_user_question` / `ask_user` 提问卡片或工具审批确认，由 Antigravity 通过 `dsh_review_respond` 结合任务目标直接代为决策并继续推进。
   - 零外部运行时依赖（Node 22+ 原生模块），Bridge 与 Sidecar 均仅监听 `127.0.0.1` 随机端口并使用 32 字节随机 Bearer Token 鉴权。

---

## 仓库结构

```text
antigravity-dsh-bridge/
├── index.mjs                    # DSH Desktop Cordis 桥接插件（含 /catalog 与 /review/* + 回调推送）
├── cordis.patch.yml             # DSH Cordis bundle 挂载声明
├── package.json                 # DSH 插件清单 (dsh.bundle)
├── locale/                      # DSH 插件中英文元数据说明
├── ui-src/settings.js           # 设置面板源码（@modelcontextprotocol/ext-apps）
├── antigravity-plugin/          # Antigravity 侧完整插件包 (dsh-code-review)
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── ui/settings-app.html     # 预编译单文件 CSP 安全设置页面
│   ├── rules/AGENTS.md
│   ├── skills/dsh-review/SKILL.md
│   ├── sidecars/notifier/       # Antigravity Sidecar：接收 DSH 回调并通过 agentapi 唤醒原对话
│   │   ├── sidecar.json
│   │   └── notifier.mjs
│   └── scripts/
│       ├── mcp-server.mjs       # Stdio MCP Server + MCP App 资源与工具
│       ├── dsh-launcher.mjs     # DSH 安装位置自动发现与自动拉起
│       └── state-store.mjs      # 设置持久化、Sidecar 探测与按任务隔离的会话映射
├── scripts/
│   ├── build-ui.mjs             # 预打包 settings-app.html（开发时使用）
│   └── install.mjs              # 一键双端安装 / 卸载脚本（自动启用 notifier sidecar）
└── test/                        # 单元测试与端到端测试 (node --test)
```

---

## 手动安装与卸载

```bash
git clone https://github.com/Asheblog/antigravity-dsh-bridge.git
cd antigravity-dsh-bridge
node ./scripts/install.mjs
```

如需在安装时顺便预置评审预设/模型/思考强度（也可装完直接在 Antigravity **DSH Review Settings** 面板下拉选择）：

```bash
node ./scripts/install.mjs \
  --preset deep-ptc \
  --provider <provider> \
  --model <model> \
  --reasoning xhigh
```

常用参数：`--dsh-home <path>`、`--dsh-profile <name>`、`--agy-plugins-dir <path>`、`--dsh-only`、`--agy-only`、`--uninstall`。

安装完成后：
1. 重载或重启 **DeepSeek Harness Desktop**（使 `antigravity-dsh-bridge` 在后台启动本地认证桥接）；
2. 在 **Antigravity** 中新开对话即可使用，或在侧边栏 / 右侧 `+` 菜单打开 **DSH Review Settings** 面板按需配置模型与思考强度。

### 验证测试

```bash
npm test
```

## License

[MIT](LICENSE)

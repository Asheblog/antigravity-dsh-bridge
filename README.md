# antigravity-dsh-bridge

> **给 Antigravity 发送下面这段话即可自动装好本项目的 Antigravity MCP 插件与 DeepSeek Harness Desktop 插件：**
>
> `请克隆或下载 https://github.com/Asheblog/antigravity-dsh-bridge.git ，运行其中的 node ./scripts/install.mjs 为我同时安装 Antigravity MCP 插件（dsh-code-review）和 DeepSeek Harness Desktop 插件（antigravity-dsh-bridge），安装完成后运行测试验证并在最后提醒我重载 DeepSeek Harness Desktop；如需指定预设/模型/思考强度（例如 deep-ptc、xhigh）请一并询问或配置。`

> [!IMPORTANT]
> **切勿只在 DeepSeek Harness（或插件市场）内单方安装本插件。**
> 单独安装 DSH 侧插件不会产生任何效果，因为驱动端位于 Antigravity 的 MCP Server 与全局规则中。请使用上方的一句话交给 Antigravity 自动完成双端安装。

---

## 作用与核心特性

本仓库包含配套的两端组件，用于让 **Antigravity** 在完成代码开发任务后，**按需**自动请求本地运行的 **DeepSeek Harness Desktop (DSH)** 执行深度 Code Review、自动修复问题、合并到默认主分支并推送远端仓库：

1. **按需触发，零日常打扰**：
   - 不使用每轮都会触发的强制 Hook，仅依赖 Antigravity MCP + 全局规则（`rules/AGENTS.md`）+ 技能（`SKILL.md`）。
   - 只在完成实际的代码开发/修复/重构任务后触发评审；纯问答、调研、只读分析不触发。
2. **100% 复用 DSH Desktop 真实环境**：
   - 会话直接创建/运行在运行中的 DSH Desktop 对应项目工作区下（与左侧侧边栏工作区对齐，可随时点开实时旁观或中途接管）。
   - 天然沿用你在 DSH Desktop 里已配好的默认预设（如 `deep-ptc` 深度 PTC 模式）、所有插件、Skills、MCP 工具与子代理调度。
3. **自动发现与自动拉起**：
   - 当 DSH Desktop 未启动时，`dsh_review_start` 会自动检测本机安装路径（环境变量 / `PATH` / shim / Windows 卸载注册表）并尝试后台拉起 DSH Desktop，轮询桥接服务就绪后再发起评审。
4. **同上下文连续 Review**：
   - 按 `(conversationId, repoRoot)` 持久化记录 DSH 会话 ID；同一开发任务需要二审、三审时自动在同一个 DSH 会话上下文中继续对话，不会每次新开零散会话。
5. **会话级模型与思考强度锁定**：
   - 支持在 MCP 调用或配置中指定 `preset` / `provider` / `model` / `reasoningEffort`（如 `deep-ptc` + `xhigh`），且**仅作用于当前评审会话**，不会篡改你在 DSH UI 中设置的全局默认模型。
6. **子代理与后台任务完整等待 + 安全通信**：
   - `POST /review/wait` 会等待主 Agent、全部子代理树及后台托管任务彻底空闲后再返回结果。
   - 零外部 npm 依赖（Node 22+ 原生模块），仅监听 `127.0.0.1` 随机端口并使用 32 字节随机 Bearer Token 鉴权。

---

## 仓库结构

```text
antigravity-dsh-bridge/
├── index.mjs                    # DSH Desktop Cordis 桥接插件（供 DSH 加载）
├── cordis.patch.yml             # DSH Cordis bundle 挂载声明
├── package.json                 # DSH 插件清单 (dsh.bundle)
├── locale/                      # DSH 插件中英文元数据说明
├── antigravity-plugin/          # Antigravity 侧完整插件包 (dsh-code-review)
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── rules/AGENTS.md
│   ├── skills/dsh-review/SKILL.md
│   └── scripts/
│       ├── mcp-server.mjs       # 5 工具 Stdio MCP Server
│       ├── dsh-launcher.mjs     # DSH 安装位置自动发现与自动拉起
│       └── state-store.mjs      # Git 仓信息与会话映射持久化
├── scripts/
│   └── install.mjs              # 一键双端安装 / 卸载脚本
└── test/                        # 单元测试与端到端测试 (node --test)
```

---

## 手动安装与可选配置

### 一键双端安装

```bash
git clone https://github.com/Asheblog/antigravity-dsh-bridge.git
cd antigravity-dsh-bridge
node ./scripts/install.mjs
```

如需默认固定评审会话使用的 DSH 预设、模型与思考强度，可在安装时附加参数（会写入 Antigravity 插件 `mcp_config.json` 的 `env`）：

```bash
node ./scripts/install.mjs \
  --preset deep-ptc \
  --provider aihub \
  --model gpt-6.2-sol \
  --reasoning xhigh
```

常用参数说明：
- `--dsh-home <path>` / `--dsh-profile <name>`：指定 DSH 配置目录与 profile（默认 `~/.dsh` 与 `desktop`）
- `--agy-plugins-dir <path>`：指定 Antigravity 插件目录（默认 `~/.gemini/config/plugins`）
- `--dsh-only` / `--agy-only`：仅安装单端
- `--uninstall`：干净卸载双端插件与配置注册

安装完成后：
1. 重载或重启 **DeepSeek Harness Desktop**（使 `antigravity-dsh-bridge` 在后台启动本地认证桥接）；
2. 在 **Antigravity** 中新开一个对话即可使用（可通过 MCP 工具 `dsh_health` 验证连通性）。

### 验证测试

```bash
npm test
```

## License

[MIT](LICENSE)

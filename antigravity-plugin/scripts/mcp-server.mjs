import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverDshExecutable, ensureBridgeOnline, probeBridgeHealth, readEndpointFile } from './dsh-launcher.mjs';
import {
  clearSessionMappings,
  getDataDir,
  getEndpointPath,
  getSidecarEndpointPath,
  inspectGitRepo,
  listSessionMappings,
  loadSettings,
  lookupSessionMeta,
  normalizePathKey,
  probeSidecarHealth,
  recordSessionMapping,
  resolveStoredSessionId,
  saveSettings,
} from './state-store.mjs';

const SERVER_INFO = {
  name: 'dsh-code-review',
  version: '0.5.3',
};

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const SETTINGS_UI_URI = 'ui://dsh-code-review/settings.html';

function resolveSettingsHtmlPath() {
  if (process.env.DSH_SETTINGS_APP_HTML) return process.env.DSH_SETTINGS_APP_HTML;
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'settings-app.html');
}

async function callBridge(path, { method = 'GET', body, timeoutMs = 30000, endpoint } = {}) {
  const activeEndpoint = endpoint || readEndpointFile(getEndpointPath());
  if (!activeEndpoint) {
    throw new Error(
      `未检测到运行中的 DeepSeek Harness Desktop 桥接端点 (${getEndpointPath()})。请确认 DeepSeek Harness Desktop 正在运行并已加载 antigravity-dsh-bridge。`,
    );
  }

  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new Error(`Bridge request ${method} ${path} timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  timer.unref?.();

  try {
    const res = await fetch(`${activeEndpoint.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${activeEndpoint.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: false, raw: text };
    }
    if (!res.ok || json?.ok === false) {
      const err = new Error(json?.error || `DSH bridge returned HTTP ${res.status}`);
      err.code = json?.code || `HTTP_${res.status}`;
      err.status = res.status;
      err.payload = json;
      throw err;
    }
    return json;
  } catch (error) {
    if (error?.cause?.code === 'ECONNREFUSED' || /ECONNREFUSED|fetch failed/i.test(String(error?.message))) {
      throw new Error(
        `无法连接到 DeepSeek Harness Desktop 桥接服务 (${activeEndpoint.url})。可能 DSH Desktop 已关闭或刚刚热重载，请重试或重启 DSH Desktop。`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function collectUiState({ autoLaunch = false } = {}) {
  const dataDir = getDataDir();
  const settings = loadSettings(dataDir);
  const discoveredExe = discoverDshExecutable();
  const sessions = listSessionMappings(dataDir);
  const sidecar = await probeSidecarHealth();

  let health = { ok: false, reason: 'endpoint_missing', endpointPath: getEndpointPath() };
  let catalog = null;
  let endpoint = null;

  if (autoLaunch) {
    const online = await ensureBridgeOnline({ autoLaunch: true });
    endpoint = online.endpoint;
    health = online.health;
  } else {
    const ep = readEndpointFile(getEndpointPath());
    if (ep) {
      const probe = await probeBridgeHealth(ep);
      if (probe.ok) {
        endpoint = ep;
        health = probe.health;
      } else {
        health = { ok: false, reason: probe.error, endpointUrl: ep.url };
      }
    }
  }

  if (endpoint && health?.ok) {
    try {
      catalog = await callBridge('/catalog', { method: 'GET', timeoutMs: 8000, endpoint });
    } catch {
      // Older bridge instance without /catalog keeps catalog as null so UI warns cleanly
      catalog = null;
    }
  }

  return {
    settings,
    health,
    sidecar,
    discoveredExe,
    catalog,
    sessions,
  };
}

export function buildReviewPrompt({
  repoRoot,
  featureBranch,
  baseBranch,
  taskSummary,
  autoMergePush,
  extraInstructions,
}) {
  const lines = [
    '你正在执行由 Antigravity 触发的无人值守代码评审与交付任务。请直接沿用当前的默认模式、已安装的所有 Skills 与插件，并按需调用子代理协作完成。',
    '',
    '### 仓库与任务上下文',
    `- 仓库路径: ${repoRoot}`,
    `- 当前开发分支: ${featureBranch}`,
    `- 目标主分支: ${baseBranch}`,
    `- 本次开发任务摘要: ${taskSummary}`,
    `- 完成后是否合并到主分支并推送远程: ${autoMergePush ? '是（必须合并并推送到 origin）' : '否（仅在当前分支评审修复）'}`,
  ];

  if (extraInstructions && extraInstructions.trim()) {
    lines.push(`- 补充要求: ${extraInstructions.trim()}`);
  }

  lines.push(
    '',
    '### 执行要求（请严格遵守）',
    '1. **全面代码 Review**：检查当前开发分支相对目标主分支（或最近提交）的所有代码变更，重点排查逻辑缺陷、边界条件、回归风险、并发/状态一致性、安全漏洞及缺失的验证测试。',
    '2. **直接修复并验证**：',
    `   - 如果发现问题，直接在 \`${featureBranch}\` 分支修复并运行相关单测/构建/静态检查验证通过，然后提交到 \`${featureBranch}\`。`,
    '   - 除非遇到无法自动解决的合并冲突、修不掉的测试失败或缺少远程仓库写入权限，否则**不要停下来向用户发起交互式确认提问**，请直接完成评审、修复与交付。',
    autoMergePush
      ? [
          '3. **合并主分支并推送远程**：',
          '   - 先执行 `git fetch origin`。',
          `   - 若当前不在 \`${baseBranch}\` 分支：切换到 \`${baseBranch}\`（若远程 \`origin/${baseBranch}\` 领先则先快进拉取 \`git pull --ff-only origin ${baseBranch}\`），将 \`${featureBranch}\` 合并进 \`${baseBranch}\`，再次确认测试/状态无回归后执行 \`git push origin ${baseBranch}\`（**严禁使用 \`--force\`**）。`,
          `   - 若开发本身就在 \`${baseBranch}\` 分支：确保已与 \`origin/${baseBranch}\` 同步并解决任何问题后提交，再 \`git push origin ${baseBranch}\`。`,
          '   - 推送完成后，确认生产服务器直接执行 `git pull` 即可拉取到最新代码。',
        ].join('\n')
      : '3. **保持在当前分支**：本次不合并也不推送主分支，修复并提交到当前分支即可。',
    '4. **最终汇报格式**（请在最后一条回复中清晰输出以下四项）：',
    '   - `status`: `clean`（未发现问题） / `fixed_and_pushed`（已修复并推送） / `blocked`（遇到阻塞）',
    '   - **发现的问题**：逐条列出问题及所在文件（若无问题写明无问题）',
    '   - **所做修复与验证**：修改内容及实际运行过的测试/命令结果',
    '   - **Git 交付结果**：目标主分支名、合并/推送后的最新 commit SHA 及是否已推送至 `origin`',
  );

  return lines.join('\n');
}

const TOOL_DEFINITIONS = [
  {
    name: 'dsh_health',
    description:
      'Check DeepSeek Harness Desktop bridge health, auto-discovered executable path, and current review settings. Set autoLaunch: true to start DSH Desktop if offline.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Optional workspace directory to also list matching DSH sessions.' },
        autoLaunch: {
          type: 'boolean',
          description: 'If DSH Desktop is offline, automatically locate and launch it (default: false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_review_start',
    description:
      'Start or continue a DeepSeek Harness Desktop code review session. Uses strict per-task session isolation (conversationId + repo + branch) by default; always pass conversationId for repeat reviews within the same task, or newSession: true for a brand-new task.',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: 'Path inside the Git repository to review.' },
        taskSummary: { type: 'string', description: 'Concise summary of the completed development task and files changed.' },
        featureBranch: { type: 'string', description: 'Working branch name (defaults to current Git branch).' },
        baseBranch: { type: 'string', description: 'Target main branch name (defaults to auto-detected origin/HEAD or main/master).' },
        sessionId: {
          type: 'string',
          description:
            'Explicit DSH session ID to reuse. If omitted and newSession is false, reuses according to sessionReusePolicy (default: per_task = only matching conversationId + repo + branch).',
        },
        conversationId: {
          type: 'string',
          description: 'Current Antigravity conversation ID so different tasks get isolated DSH sessions.',
        },
        newSession: {
          type: 'boolean',
          description: 'Force starting a brand-new DSH session instead of reusing an existing one (default: false).',
        },
        autoMergePush: {
          type: 'boolean',
          description: 'Have DSH merge to main branch and push to origin after review/fixes (defaults to saved setting, normally true).',
        },
        allowDirty: {
          type: 'boolean',
          description: 'Allow starting review even if working tree has uncommitted changes (default: false).',
        },
        autoLaunch: {
          type: 'boolean',
          description: 'Automatically discover and start DeepSeek Harness Desktop if not running (defaults to saved setting, normally true).',
        },
        extraInstructions: { type: 'string', description: 'Additional review instructions or test commands to pass to DSH.' },
        preset: { type: 'string', description: 'Optional DSH agent preset override (defaults to saved UI setting / DSH active preset).' },
        provider: { type: 'string', description: 'Optional DSH model provider override.' },
        model: { type: 'string', description: 'Optional DSH model ID override.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort override (e.g. "xhigh").' },
        waitMode: {
          type: 'string',
          enum: ['auto', 'push', 'wait'],
          description:
            'Result delivery mode: "auto" (default, uses Sidecar agentapi push when available and falls back to dsh_review_wait), "push", or "wait" (always block/poll via dsh_review_wait).',
        },
      },
      required: ['repoPath', 'taskSummary'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_review_wait',
    description:
      'Wait for an active DSH review session to finish (across subagents and background jobs). If status is "running", call dsh_review_wait again. If status is "input_required", Antigravity MUST decide autonomously and call dsh_review_respond instead of asking the user.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session ID returned by dsh_review_start.' },
        afterSeq: { type: 'integer', description: 'Event cursor returned by dsh_review_start.' },
        repoPath: { type: 'string', description: 'Optional Git repository path to inspect final commit state on completion.' },
        timeoutSeconds: { type: 'number', description: 'Wait slice in seconds (default: 150, max: 300).' },
      },
      required: ['sessionId', 'afterSeq'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_review_respond',
    description:
      'Submit Antigravity\'s autonomous decision to a pending DSH question (ask_user_question / deep-ptc ask_user card) or tool approval prompt so DSH continues automatically without asking the user.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session ID.' },
        interactionId: {
          type: 'string',
          description: 'Interaction ID returned in dsh_review_wait\'s interaction object when status is "input_required".',
        },
        answers: {
          type: 'array',
          description: 'Structured answers for ask_user_question / question cards.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Question ID.' },
              selected: { type: 'array', items: { type: 'string' }, description: 'Selected option label(s) or value(s).' },
              custom: { type: 'string', description: 'Optional free-text / rationale answer.' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        decision: {
          type: 'string',
          enum: ['allow', 'reject', 'cancel'],
          description: 'Decision for approval/request prompts.',
        },
        replyText: {
          type: 'string',
          description: 'Decisive answer text or rationale (used for question cards or free-text questions).',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_review_messages',
    description: 'Read messages from a DSH review session after afterSeq without blocking.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session ID.' },
        afterSeq: { type: 'integer', description: 'Optional starting sequence offset (default: -1).' },
        maxMessages: { type: 'integer', description: 'Maximum messages to return (default: 30).' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_review_cancel',
    description: 'Cancel an active turn in a DSH review session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'DSH session ID to cancel.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_settings_ui',
    description:
      'Open the interactive DSH Review Settings UI to inspect DSH Desktop status and configure the review preset, model, reasoning effort, permissions, auto-merge-push, auto-launch, and session reuse policy.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: SETTINGS_UI_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'DSH Review Settings' },
          { type: 'global', title: 'DSH Review Settings' },
        ],
      },
    },
  },
  {
    name: 'dsh_app_get_state',
    description: 'Internal MCP App tool: fetch live DSH bridge health, catalog, saved settings, and session bindings.',
    inputSchema: {
      type: 'object',
      properties: {
        autoLaunch: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'dsh_app_save_settings',
    description: 'Internal MCP App tool: persist DSH review settings.',
    inputSchema: {
      type: 'object',
      properties: {
        preset: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string' },
        permissionPreset: { type: 'string' },
        autoMergePush: { type: 'boolean' },
        autoLaunch: { type: 'boolean' },
        sessionReusePolicy: { type: 'string', enum: ['per_task', 'per_branch', 'always_new'] },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'dsh_app_clear_sessions',
    description: 'Internal MCP App tool: clear one or all stored DSH review session mappings.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        all: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

function toolResult(payload, isError = false, structuredContent) {
  return {
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function resolveOpt(argVal, savedVal, envKey) {
  if (typeof argVal === 'string' && argVal.trim()) return argVal.trim();
  if (typeof savedVal === 'string' && savedVal.trim()) return savedVal.trim();
  const envVal = process.env[envKey];
  if (typeof envVal === 'string' && envVal.trim()) return envVal.trim();
  return undefined;
}

async function handleToolCall(name, args = {}) {
  const dataDir = getDataDir();

  if (name === 'dsh_settings_ui') {
    const state = await collectUiState({ autoLaunch: false });
    const summary = {
      health: state.health,
      settings: state.settings,
      sessionCount: state.sessions.length,
      catalogAvailable: Boolean(state.catalog),
    };
    return toolResult(summary, false, state);
  }

  if (name === 'dsh_app_get_state') {
    const state = await collectUiState({ autoLaunch: args.autoLaunch === true });
    return toolResult({ ok: true }, false, state);
  }

  if (name === 'dsh_app_save_settings') {
    const saved = saveSettings(args, dataDir);
    return toolResult({ ok: true, settings: saved }, false, { ok: true, settings: saved });
  }

  if (name === 'dsh_app_clear_sessions') {
    const sessions = clearSessionMappings({ sessionId: args.sessionId, all: args.all === true }, dataDir);
    return toolResult({ ok: true, sessions }, false, { ok: true, sessions });
  }

  if (name === 'dsh_health') {
    const discoveredExe = discoverDshExecutable();
    const settings = loadSettings(dataDir);
    const sidecar = await probeSidecarHealth();
    if (args.autoLaunch === true) {
      const online = await ensureBridgeOnline({ autoLaunch: true });
      let sessions = null;
      if (args.cwd) {
        sessions = await callBridge(`/sessions?cwd=${encodeURIComponent(args.cwd)}&limit=10`, {
          method: 'GET',
          timeoutMs: 10000,
          endpoint: online.endpoint,
        });
      }
      return toolResult({
        health: online.health,
        launched: online.launched,
        ...(online.launchMethod ? { launchMethod: online.launchMethod } : {}),
        discoveredExe,
        sidecar,
        settings,
        ...(sessions ? { sessions: sessions.items } : {}),
      });
    }

    const endpoint = readEndpointFile(getEndpointPath());
    if (!endpoint) {
      return toolResult({
        health: { ok: false, reason: 'endpoint_missing', endpointPath: getEndpointPath() },
        discoveredExe,
        sidecar,
        settings,
      });
    }
    const probe = await probeBridgeHealth(endpoint);
    if (!probe.ok) {
      return toolResult({
        health: { ok: false, reason: probe.error, endpointUrl: endpoint.url },
        discoveredExe,
        sidecar,
        settings,
      });
    }
    let sessions = null;
    if (args.cwd) {
      sessions = await callBridge(`/sessions?cwd=${encodeURIComponent(args.cwd)}&limit=10`, {
        method: 'GET',
        timeoutMs: 10000,
        endpoint,
      });
    }
    return toolResult({
      health: probe.health,
      discoveredExe,
      sidecar,
      settings,
      ...(sessions ? { sessions: sessions.items } : {}),
    });
  }

  if (name === 'dsh_review_start') {
    const repoPath = typeof args.repoPath === 'string' ? args.repoPath.trim() : '';
    const taskSummary = typeof args.taskSummary === 'string' ? args.taskSummary.trim() : '';
    if (!repoPath) return toolResult('repoPath 不能为空。', true);
    if (!taskSummary) return toolResult('taskSummary 不能为空。', true);

    const git = inspectGitRepo(repoPath);
    if (!git.isGit) {
      return toolResult(`指定路径不是 Git 仓库 (${repoPath}): ${git.reason}`, true);
    }
    if (git.dirty && args.allowDirty !== true) {
      return toolResult(
        {
          error: '工作区存在未提交改动，请先将改动 commit 到当前分支后再调用 dsh_review_start。',
          repoRoot: git.repoRoot,
          branch: git.branch,
          status: git.statusPorcelain,
        },
        true,
      );
    }

    const settings = loadSettings(dataDir);
    const shouldAutoLaunch = typeof args.autoLaunch === 'boolean' ? args.autoLaunch : settings.autoLaunch;
    const online = await ensureBridgeOnline({ autoLaunch: shouldAutoLaunch });

    const featureBranch = (typeof args.featureBranch === 'string' && args.featureBranch.trim()) || git.branch;
    const baseBranch = (typeof args.baseBranch === 'string' && args.baseBranch.trim()) || git.baseBranch;
    const autoMergePush = typeof args.autoMergePush === 'boolean' ? args.autoMergePush : settings.autoMergePush;
    const newSession = args.newSession === true;
    const explicitSessionId =
      typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : null;
    const conversationId =
      typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : null;
    const waitMode = typeof args.waitMode === 'string' && args.waitMode.trim() ? args.waitMode.trim() : 'auto';

    let sidecarProbe = null;
    let callback = null;
    let pushUnavailableReason = null;
    if (waitMode === 'wait') {
      pushUnavailableReason = 'forced_wait';
    } else if (!conversationId) {
      pushUnavailableReason = 'missing_conversation_id';
    } else {
      sidecarProbe = await probeSidecarHealth();
      if (!sidecarProbe.ok) {
        pushUnavailableReason = sidecarProbe.reason || 'sidecar_offline';
      } else if (online.health?.supportsPushCallback === false) {
        pushUnavailableReason = 'bridge_no_push_support';
      } else {
        callback = {
          url: `${sidecarProbe.endpoint.url}/dsh-event`,
          token: sidecarProbe.endpoint.token,
          sidecarEndpointPath: getSidecarEndpointPath(),
          conversationId,
          repoPath: git.repoRoot,
        };
      }
    }

    const reusePolicy = settings.sessionReusePolicy || 'per_task';
    const autoLookupSessionId =
      !newSession && !explicitSessionId
        ? resolveStoredSessionId(
            { conversationId, repoKey: git.repoKey, branch: featureBranch, policy: reusePolicy },
            dataDir,
          )
        : null;
    const targetSessionId = explicitSessionId || autoLookupSessionId;

    const prompt = buildReviewPrompt({
      repoRoot: git.repoRoot,
      featureBranch,
      baseBranch,
      taskSummary,
      autoMergePush,
      extraInstructions: args.extraInstructions,
    });

    const preset = resolveOpt(args.preset, settings.preset, 'DSH_REVIEW_PRESET');
    const explicitArgModelPair =
      typeof args.provider === 'string' && args.provider.trim() && typeof args.model === 'string' && args.model.trim();
    const provider = explicitArgModelPair
      ? args.provider.trim()
      : resolveOpt(args.provider, settings.provider, 'DSH_REVIEW_PROVIDER');
    const model = explicitArgModelPair
      ? args.model.trim()
      : resolveOpt(args.model, settings.model, 'DSH_REVIEW_MODEL');
    const reasoningEffort = resolveOpt(args.reasoningEffort, settings.reasoningEffort, 'DSH_REVIEW_REASONING');
    const permissionPreset =
      resolveOpt(undefined, settings.permissionPreset, 'DSH_REVIEW_PERMISSION_PRESET') || 'danger-full-access';

    const basePayload = {
      cwd: git.repoRoot,
      prompt,
      ...(preset ? { preset } : {}),
      ...(provider && model ? { provider, model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      permissionPreset,
      title: `Code Review: ${featureBranch}`,
      deliveryMode: 'queue',
      ...(callback ? { callback } : {}),
    };

    let response;
    let fallbackNote = null;
    try {
      response = await callBridge('/review/start', {
        method: 'POST',
        endpoint: online.endpoint,
        body: {
          ...basePayload,
          ...(targetSessionId && !newSession ? { sessionId: targetSessionId, newSession: false } : { newSession: true }),
        },
        timeoutMs: 30000,
      });
    } catch (error) {
      const staleAutoLookup =
        !explicitSessionId &&
        Boolean(autoLookupSessionId) &&
        ['session/not-found', 'SESSION_ARCHIVED', 'SESSION_CWD_MISMATCH'].includes(error?.code);
      if (!staleAutoLookup) throw error;

      fallbackNote = `原自动关联会话 ${autoLookupSessionId} 不可复用 (${error.code})，已自动新建会话。`;
      response = await callBridge('/review/start', {
        method: 'POST',
        endpoint: online.endpoint,
        body: { ...basePayload, newSession: true },
        timeoutMs: 30000,
      });
    }

    recordSessionMapping(
      {
        conversationId,
        repoKey: git.repoKey,
        repoRoot: git.repoRoot,
        branch: featureBranch,
        sessionId: response.sessionId,
        taskSummary,
      },
      dataDir,
    );

    const pushActive = response.pushRegistered === true;
    const mcpDeliveryMode = pushActive ? 'push' : 'wait';
    if (!pushActive && !pushUnavailableReason) {
      pushUnavailableReason = 'bridge_did_not_register_push';
    }

    return toolResult({
      ...response,
      repoRoot: git.repoRoot,
      featureBranch,
      baseBranch,
      autoMergePush,
      sessionReusePolicy: reusePolicy,
      deliveryMode: mcpDeliveryMode,
      pushActive,
      ...(pushUnavailableReason ? { pushUnavailableReason } : {}),
      ...(online.launched
        ? {
            autoLaunched: {
              launched: true,
              method: online.launchMethod,
              exePath: online.exePath,
              source: online.discoverySource,
            },
          }
        : {}),
      ...(fallbackNote ? { note: fallbackNote } : {}),
      nextAction: pushActive
        ? `DSH 已启动评审并注册 dsh-code-review/notifier 推送回调。请不要调用 dsh_review_wait 阻塞轮询；向用户简短说明已转交 DSH 后台异步评审后直接结束本轮，等待 DSH 完成或需要决策时自动通过 agentapi send-message 唤醒本对话。`
        : `请立即调用 dsh_review_wait(sessionId="${response.sessionId}", afterSeq=${response.afterSeq}, repoPath="${git.repoRoot}") 等待评审与交付完成。`,
    });
  }

  if (name === 'dsh_review_wait') {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    const afterSeq = Number(args.afterSeq);
    if (!sessionId) return toolResult('sessionId 不能为空。', true);
    if (!Number.isSafeInteger(afterSeq)) return toolResult('afterSeq 必须是整数。', true);

    const timeoutSeconds = Math.max(5, Math.min(300, Number(args.timeoutSeconds ?? 150) || 150));
    const timeoutMs = Math.floor(timeoutSeconds * 1000);
    const result = await callBridge('/review/wait', {
      method: 'POST',
      body: { sessionId, afterSeq, timeoutMs },
      timeoutMs: timeoutMs + 15000,
    });

    const storedMeta = lookupSessionMeta(sessionId, dataDir);
    const effectiveRepoPath =
      (typeof args.repoPath === 'string' && args.repoPath.trim()) || storedMeta?.repoRoot || null;

    let postGit = null;
    if (result.status === 'completed' && effectiveRepoPath) {
      const inspected = inspectGitRepo(effectiveRepoPath);
      if (inspected.isGit) {
        postGit = {
          repoRoot: inspected.repoRoot,
          branch: inspected.branch,
          head: inspected.head,
          baseBranch: inspected.baseBranch,
          dirty: inspected.dirty,
          lastCommit: inspected.lastCommit,
        };
      }
    }

    return toolResult({
      ...result,
      ...(postGit ? { postGit } : {}),
      ...(result.status === 'running'
        ? {
            nextAction: `DSH 仍在执行评审/测试/子代理任务，请继续调用 dsh_review_wait(sessionId="${sessionId}", afterSeq=${afterSeq}${effectiveRepoPath ? `, repoPath="${effectiveRepoPath}"` : ''})。`,
          }
        : {}),
      ...(result.status === 'input_required'
        ? {
            nextAction: `DSH 发起了询问/决策确认（非阻塞卡片或阻塞提问/审批）。请由你（Antigravity）结合当前任务目标与工程最佳实践直接替用户做出决策，立即调用 dsh_review_respond(sessionId="${sessionId}"${result.interaction?.interactionId ? `, interactionId="${result.interaction.interactionId}"` : ''}, ...) 提交选择或批准，随后继续等待或推进评审完成；不要把该询问直接转抛给用户（除非缺少外部密钥/账号或存在任务外不可逆破坏风险）。`,
          }
        : {}),
    });
  }

  if (name === 'dsh_review_respond') {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) return toolResult('sessionId 不能为空。', true);
    const storedMeta = lookupSessionMeta(sessionId, dataDir);
    const sidecarProbe = storedMeta?.conversationId ? await probeSidecarHealth() : null;
    const callback = sidecarProbe?.ok
      ? {
          url: `${sidecarProbe.endpoint.url}/dsh-event`,
          token: sidecarProbe.endpoint.token,
          sidecarEndpointPath: getSidecarEndpointPath(),
          conversationId: storedMeta.conversationId,
          ...(storedMeta.repoRoot ? { repoPath: storedMeta.repoRoot } : {}),
        }
      : null;

    const res = await callBridge('/review/respond', {
      method: 'POST',
      body: {
        sessionId,
        ...(typeof args.interactionId === 'string' && args.interactionId.trim()
          ? { interactionId: args.interactionId.trim() }
          : {}),
        ...(Array.isArray(args.answers) ? { answers: args.answers } : {}),
        ...(typeof args.decision === 'string' && args.decision.trim() ? { decision: args.decision.trim() } : {}),
        ...(typeof args.replyText === 'string' && args.replyText.trim() ? { replyText: args.replyText.trim() } : {}),
        ...(callback ? { callback } : {}),
      },
      timeoutMs: 15000,
    });
    const nextAfterSeq = Number.isSafeInteger(res.afterSeq) ? res.afterSeq : -1;
    const pushActive = res.pushRegistered === true;
    return toolResult({
      ...res,
      deliveryMode: pushActive ? 'push' : 'wait',
      pushActive,
      nextAction: pushActive
        ? `已提交决策给 DSH 并重新注册 Sidecar 推送回调。请不要调用 dsh_review_wait，直接结束本轮等待 DSH 下一次自动唤醒。`
        : `已提交决策给 DSH，请立即继续调用 dsh_review_wait(sessionId="${sessionId}", afterSeq=${nextAfterSeq}${storedMeta?.repoRoot ? `, repoPath="${storedMeta.repoRoot}"` : ''}) 等待评审完成。`,
    });
  }

  if (name === 'dsh_review_messages') {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) return toolResult('sessionId 不能为空。', true);
    const afterSeq = Number.isSafeInteger(args.afterSeq) ? args.afterSeq : -1;
    const maxMessages = Number.isSafeInteger(args.maxMessages) && args.maxMessages > 0 ? args.maxMessages : 30;
    const res = await callBridge('/review/messages', {
      method: 'POST',
      body: { sessionId, afterSeq, maxMessages },
      timeoutMs: 15000,
    });
    return toolResult(res);
  }

  if (name === 'dsh_review_cancel') {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!sessionId) return toolResult('sessionId 不能为空。', true);
    const res = await callBridge('/review/cancel', {
      method: 'POST',
      body: { sessionId },
      timeoutMs: 15000,
    });
    return toolResult(res);
  }

  return toolResult(`Unknown tool: ${name}`, true);
}

export async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: SETTINGS_UI_URI,
            name: 'DSH Review Settings',
            description: 'Configure DeepSeek Harness Desktop model, reasoning effort, preset, and session isolation.',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    };
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri !== SETTINGS_UI_URI) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown resource URI: ${uri}` },
      };
    }
    const htmlPath = resolveSettingsHtmlPath();
    if (!existsSync(htmlPath)) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: `Settings UI HTML not found: ${htmlPath}` },
      };
    }
    const htmlText = readFileSync(htmlPath, 'utf8');
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: SETTINGS_UI_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: htmlText,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOL_DEFINITIONS },
    };
  }

  if (method === 'tools/call') {
    try {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: toolResult(error instanceof Error ? error.message : String(error), true),
      };
    }
  }

  if (isNotification) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startStdioServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inFlight = 0;
  let closed = false;

  function maybeExit() {
    if (closed && inFlight === 0) {
      process.exit(0);
    }
  }

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error.message}` } }) +
          '\n',
      );
      return;
    }

    inFlight += 1;
    void handleJsonRpcMessage(parsed)
      .then((response) => {
        if (response) {
          process.stdout.write(JSON.stringify(response) + '\n');
        }
      })
      .catch((error) => {
        process.stderr.write(`[dsh-code-review-mcp] unhandled error: ${error?.stack || error}\n`);
        if (parsed?.id !== undefined && parsed?.id !== null) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
            }) + '\n',
          );
        }
      })
      .finally(() => {
        inFlight -= 1;
        maybeExit();
      });
  });

  rl.on('close', () => {
    closed = true;
    maybeExit();
  });
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  normalizePathKey(fileURLToPath(import.meta.url)) === normalizePathKey(process.argv[1]);

if (isEntrypoint) {
  startStdioServer();
}

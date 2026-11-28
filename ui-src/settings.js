import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';

const FALLBACK_EFFORTS = [
  { id: '', name: '跟随模型默认' },
  { id: 'off', name: 'off (关闭思考)' },
  { id: 'low', name: 'low' },
  { id: 'medium', name: 'medium' },
  { id: 'high', name: 'high' },
  { id: 'xhigh', name: 'xhigh' },
  { id: 'max', name: 'max' },
];

const FALLBACK_PERMISSIONS = [
  { id: 'danger-full-access', name: 'danger-full-access (完全权限，无人值守推荐)' },
  { id: 'workspace-write', name: 'workspace-write (仅工作区写入)' },
  { id: 'read-only', name: 'read-only (只读)' },
];

const REUSE_POLICIES = [
  {
    id: 'per_task',
    label: 'per_task · 按任务隔离（同对话 + 同分支复审才复用，新任务开新会话 · 推荐）',
  },
  {
    id: 'per_branch',
    label: 'per_branch · 按分支复用（同一仓库同一分支跨对话复用）',
  },
  {
    id: 'always_new',
    label: 'always_new · 每次评审新建独立 DSH 会话',
  },
];

const app = new App({ name: 'DSH Review Settings', version: '0.3.0' }, {});

const state = {
  loading: true,
  saving: false,
  launching: false,
  toast: null,
  settings: {
    preset: '',
    provider: '',
    model: '',
    reasoningEffort: '',
    permissionPreset: 'danger-full-access',
    autoMergePush: true,
    autoLaunch: true,
    sessionReusePolicy: 'per_task',
  },
  health: null,
  discoveredExe: null,
  catalog: null,
  sessions: [],
};

const rootEl = document.getElementById('app');

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (typeof v === 'boolean') {
      if (v) node.setAttribute(k, '');
      node[k] = v;
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function showToast(text, kind = 'info') {
  state.toast = { text, kind };
  render();
  setTimeout(() => {
    if (state.toast?.text === text) {
      state.toast = null;
      render();
    }
  }, 3500);
}

function applyPayload(sc) {
  if (!sc || typeof sc !== 'object') return;
  if (sc.settings) state.settings = { ...state.settings, ...sc.settings };
  if ('health' in sc) state.health = sc.health;
  if ('discoveredExe' in sc) state.discoveredExe = sc.discoveredExe;
  if ('catalog' in sc) state.catalog = sc.catalog;
  if (Array.isArray(sc.sessions)) state.sessions = sc.sessions;
  state.loading = false;
}

async function fetchState(autoLaunch = false) {
  state.launching = autoLaunch;
  if (!autoLaunch) state.loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'dsh_app_get_state',
      arguments: autoLaunch ? { autoLaunch: true } : {},
    });
    if (res?.isError) {
      const msg = res.content?.[0]?.text || '加载状态失败';
      showToast(msg, 'error');
    } else if (res?.structuredContent) {
      applyPayload(res.structuredContent);
      if (autoLaunch && res.structuredContent.health?.ok) {
        showToast('DSH Desktop 桥接服务已上线，模型目录已刷新', 'success');
      }
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    state.loading = false;
    state.launching = false;
    render();
  }
}

async function persistSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  state.saving = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'dsh_app_save_settings',
      arguments: state.settings,
    });
    if (res?.isError) {
      showToast(res.content?.[0]?.text || '保存失败', 'error');
    } else if (res?.structuredContent?.settings) {
      state.settings = { ...state.settings, ...res.structuredContent.settings };
      showToast('配置已保存，下次调用评审立即生效', 'success');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    state.saving = false;
    render();
  }
}

async function clearSession({ sessionId, all = false }) {
  try {
    const res = await app.callServerTool({
      name: 'dsh_app_clear_sessions',
      arguments: all ? { all: true } : { sessionId },
    });
    if (res?.isError) {
      showToast(res.content?.[0]?.text || '清理会话失败', 'error');
    } else if (res?.structuredContent) {
      state.sessions = Array.isArray(res.structuredContent.sessions) ? res.structuredContent.sessions : [];
      showToast(all ? '已清空全部会话映射' : `已解除会话 ${sessionId} 绑定`, 'success');
      render();
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  }
}

function findSelectedModelMeta() {
  const { provider, model } = state.settings;
  if (!provider || !model || !Array.isArray(state.catalog?.models?.groups)) return null;
  const grp = state.catalog.models.groups.find((g) => g.id === provider);
  return grp?.models?.find((m) => m.id === model) || null;
}

function getEffortOptions() {
  const meta = findSelectedModelMeta();
  const list = meta?.reasoning?.efforts;
  if (Array.isArray(list) && list.length > 0) {
    const opts = [{ id: '', name: '跟随模型默认' }];
    for (const item of list) {
      opts.push({ id: item.id, name: item.name || item.id });
    }
    return opts;
  }
  return FALLBACK_EFFORTS;
}

function renderStatusCard() {
  const online = Boolean(state.health?.ok);
  const catalogNotice =
    online && state.catalog === null
      ? '桥接已在线，但当前运行中的 DSH 尚未加载 /catalog 接口（请重载一次 DSH Desktop 获取动态模型列表，或先沿用下方已保存/自定义配置）。'
      : null;

  const badge = el('span', {
    className: `badge ${online ? 'badge-ok' : 'badge-off'}`,
    textContent: online ? `已连接 · PID ${state.health.pid}` : '未连接 / DSH 未启动',
  });

  const actions = el('div', { className: 'row-actions' }, [
    el('button', {
      className: 'btn btn-secondary',
      type: 'button',
      disabled: state.loading || state.launching,
      textContent: state.loading ? '刷新中...' : '刷新目录',
      onClick: () => fetchState(false),
    }),
    !online &&
      el('button', {
        className: 'btn btn-primary',
        type: 'button',
        disabled: state.launching,
        textContent: state.launching ? '拉起中...' : '拉起 DSH Desktop',
        onClick: () => fetchState(true),
      }),
  ]);

  const details = [];
  if (state.discoveredExe?.exePath) {
    details.push(`可执行文件: ${state.discoveredExe.exePath}`);
  }
  if (online && state.catalog?.models?.default) {
    const d = state.catalog.models.default;
    details.push(`DSH 全局默认: ${d.provider || '-'}/${d.model || '-'}${d.reasoningEffort ? ` (${d.reasoningEffort})` : ''}`);
  }

  return el('section', { className: 'card' }, [
    el('div', { className: 'card-head' }, [
      el('div', { className: 'title-group' }, [el('h2', { textContent: 'DeepSeek Harness 状态' }), badge]),
      actions,
    ]),
    details.length > 0 && el('p', { className: 'muted small', textContent: details.join('  ·  ') }),
    catalogNotice && el('div', { className: 'notice', textContent: catalogNotice }),
  ]);
}

function renderModelSettingsCard() {
  const s = state.settings;
  const presets = Array.isArray(state.catalog?.presets) ? state.catalog.presets : [];
  const presetOptions = [el('option', { value: '', textContent: `跟随 DSH 默认${state.catalog?.defaultPreset ? ` (${state.catalog.defaultPreset})` : ''}` })];
  const seenPresets = new Set(['']);
  for (const p of presets) {
    if (!p?.id || seenPresets.has(p.id)) continue;
    seenPresets.add(p.id);
    presetOptions.push(
      el('option', {
        value: p.id,
        textContent: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
      }),
    );
  }
  if (s.preset && !seenPresets.has(s.preset)) {
    presetOptions.push(el('option', { value: s.preset, textContent: `${s.preset} (当前已保存)` }));
  }

  const presetSelect = el(
    'select',
    {
      className: 'input',
      onChange: (e) => persistSettings({ preset: e.target.value }),
    },
    presetOptions,
  );
  presetSelect.value = s.preset || '';

  // Model selector grouped by provider
  const groups = Array.isArray(state.catalog?.models?.groups) ? state.catalog.models.groups : [];
  const currentModelKey = s.provider && s.model ? `${s.provider}::${s.model}` : '';
  const modelChildren = [el('option', { value: '', textContent: '跟随 DSH 当前默认模型' })];
  const seenModels = new Set(['']);

  for (const g of groups) {
    const optGroup = el('optgroup', { label: g.name ? `${g.name} (${g.id})` : g.id });
    for (const m of g.models || []) {
      const key = `${g.id}::${m.id}`;
      seenModels.add(key);
      optGroup.appendChild(
        el('option', {
          value: key,
          textContent: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
        }),
      );
    }
    if (optGroup.children.length > 0) modelChildren.push(optGroup);
  }
  if (currentModelKey && !seenModels.has(currentModelKey)) {
    modelChildren.push(
      el('option', {
        value: currentModelKey,
        textContent: `${s.provider} / ${s.model} (当前已保存)`,
      }),
    );
  }

  const modelSelect = el(
    'select',
    {
      className: 'input',
      onChange: (e) => {
        const val = e.target.value;
        if (!val) {
          persistSettings({ provider: '', model: '' });
          return;
        }
        const idx = val.indexOf('::');
        const provider = val.slice(0, idx);
        const model = val.slice(idx + 2);
        persistSettings({ provider, model });
      },
    },
    modelChildren,
  );
  modelSelect.value = currentModelKey;

  // Reasoning effort pills + custom fallback
  const effortOpts = getEffortOptions();
  const seenEfforts = new Set(effortOpts.map((o) => o.id));
  if (s.reasoningEffort && !seenEfforts.has(s.reasoningEffort)) {
    effortOpts.push({ id: s.reasoningEffort, name: s.reasoningEffort });
  }

  const effortPills = el(
    'div',
    { className: 'pills' },
    effortOpts.map((opt) =>
      el('button', {
        type: 'button',
        className: `pill ${(s.reasoningEffort || '') === opt.id ? 'pill-active' : ''}`,
        textContent: opt.name,
        onClick: () => persistSettings({ reasoningEffort: opt.id }),
      }),
    ),
  );

  // Permission preset
  const ppList =
    Array.isArray(state.catalog?.permissionPresets) && state.catalog.permissionPresets.length > 0
      ? state.catalog.permissionPresets
      : FALLBACK_PERMISSIONS;
  const seenPp = new Set();
  const ppOptions = [];
  for (const pp of ppList) {
    if (!pp?.id || seenPp.has(pp.id)) continue;
    seenPp.add(pp.id);
    ppOptions.push(el('option', { value: pp.id, textContent: pp.name || pp.id }));
  }
  if (s.permissionPreset && !seenPp.has(s.permissionPreset)) {
    ppOptions.push(el('option', { value: s.permissionPreset, textContent: s.permissionPreset }));
  }

  const ppSelect = el(
    'select',
    {
      className: 'input',
      onChange: (e) => persistSettings({ permissionPreset: e.target.value }),
    },
    ppOptions,
  );
  ppSelect.value = s.permissionPreset || 'danger-full-access';

  return el('section', { className: 'card' }, [
    el('div', { className: 'card-head' }, [
      el('h2', { textContent: '评审模型与思考强度' }),
      el('span', { className: 'muted small', textContent: '仅作用于评审会话，不修改 DSH 全局默认' }),
    ]),
    el('div', { className: 'grid' }, [
      el('label', { className: 'field' }, [el('span', { className: 'label', textContent: 'Agent 预设' }), presetSelect]),
      el('label', { className: 'field' }, [el('span', { className: 'label', textContent: '模型 (Provider / Model)' }), modelSelect]),
    ]),
    el('div', { className: 'field' }, [
      el('span', { className: 'label', textContent: '思考强度 (Reasoning Effort)' }),
      effortPills,
    ]),
    el('div', { className: 'field' }, [
      el('span', { className: 'label', textContent: 'DSH 权限预设' }),
      ppSelect,
    ]),
  ]);
}

function renderBehaviorCard() {
  const s = state.settings;
  const policySelect = el(
    'select',
    {
      className: 'input',
      onChange: (e) => persistSettings({ sessionReusePolicy: e.target.value }),
    },
    REUSE_POLICIES.map((p) => el('option', { value: p.id, textContent: p.label })),
  );
  policySelect.value = s.sessionReusePolicy || 'per_task';

  const autoMergeCheck = el('input', {
    type: 'checkbox',
    checked: Boolean(s.autoMergePush),
    onChange: (e) => persistSettings({ autoMergePush: e.target.checked }),
  });

  const autoLaunchCheck = el('input', {
    type: 'checkbox',
    checked: Boolean(s.autoLaunch),
    onChange: (e) => persistSettings({ autoLaunch: e.target.checked }),
  });

  return el('section', { className: 'card' }, [
    el('h2', { textContent: '会话隔离与交付策略' }),
    el('label', { className: 'field' }, [
      el('span', { className: 'label', textContent: 'DSH 会话复用策略' }),
      policySelect,
    ]),
    el('label', { className: 'toggle' }, [
      autoMergeCheck,
      el('span', { textContent: '评审/修复后自动合并到默认主分支并 git push 推送远端' }),
    ]),
    el('label', { className: 'toggle' }, [
      autoLaunchCheck,
      el('span', { textContent: 'DSH Desktop 未运行时自动发现安装位置并拉起' }),
    ]),
  ]);
}

function renderSessionsCard() {
  const rows =
    state.sessions.length === 0
      ? el('p', { className: 'muted small', textContent: '当前没有已记录的任务评审会话绑定。' })
      : el(
          'div',
          { className: 'session-list' },
          state.sessions.map((item) =>
            el('div', { className: 'session-row' }, [
              el('div', { className: 'session-info' }, [
                el('div', {
                  className: 'session-title',
                  textContent: `${item.repoRoot || item.repoKey}  [${item.branch || '-'}]`,
                }),
                el('div', {
                  className: 'muted small',
                  textContent: `DSH: ${item.sessionId}${item.conversationId ? `  ·  AGY: ${item.conversationId.slice(0, 8)}...` : ''}${item.taskSummary ? `  ·  ${item.taskSummary}` : ''}`,
                }),
              ]),
              el('button', {
                type: 'button',
                className: 'btn btn-danger-ghost',
                textContent: '解绑',
                onClick: () => clearSession({ sessionId: item.sessionId }),
              }),
            ]),
          ),
        );

  return el('section', { className: 'card' }, [
    el('div', { className: 'card-head' }, [
      el('h2', { textContent: `已绑定的评审会话 (${state.sessions.length})` }),
      state.sessions.length > 0 &&
        el('button', {
          type: 'button',
          className: 'btn btn-danger-ghost',
          textContent: '清空全部',
          onClick: () => clearSession({ all: true }),
        }),
    ]),
    rows,
  ]);
}

function render() {
  if (!rootEl) return;
  rootEl.innerHTML = '';

  const header = el('header', { className: 'header' }, [
    el('div', {}, [
      el('h1', { textContent: 'DSH Review Settings' }),
      el('p', {
        className: 'muted small',
        textContent: '配置 Antigravity 触发 DeepSeek Harness Desktop 代码评审时的预设、模型、思考强度与会话隔离策略。',
      }),
    ]),
  ]);

  const toastEl =
    state.toast &&
    el('div', {
      className: `toast toast-${state.toast.kind}`,
      textContent: state.toast.text,
    });

  rootEl.appendChild(
    el('main', { className: 'container' }, [
      header,
      toastEl,
      renderStatusCard(),
      renderModelSettingsCard(),
      renderBehaviorCard(),
      renderSessionsCard(),
    ]),
  );
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {
  state.loading = true;
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyPayload(result.structuredContent);
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

async function init() {
  try {
    await app.connect();
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (state.loading) {
      await fetchState(false);
    }
  } catch (err) {
    state.loading = false;
    showToast(`连接宿主失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

void init();

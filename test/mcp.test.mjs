import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverDshExecutable, ensureBridgeOnline, launchDshExecutable } from '../antigravity-plugin/scripts/dsh-launcher.mjs';
import { createNotifierServer, formatPushMessage, resolveAgentApiInvocation } from '../antigravity-plugin/sidecars/notifier/notifier.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');
const MCP_SCRIPT = join(REPO_ROOT, 'antigravity-plugin', 'scripts', 'mcp-server.mjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function createTempRepo(root) {
  const bareDir = join(root, 'origin.git');
  const workDir = join(root, 'repo');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  git(bareDir, ['init', '--bare', '--initial-branch=main']);
  git(workDir, ['init', '--initial-branch=main']);
  git(workDir, ['config', 'user.email', 'test@example.com']);
  git(workDir, ['config', 'user.name', 'Test User']);
  writeFileSync(join(workDir, 'README.md'), 'init\n', 'utf8');
  git(workDir, ['add', '.']);
  git(workDir, ['commit', '-m', 'init']);
  git(workDir, ['remote', 'add', 'origin', bareDir]);
  git(workDir, ['push', '-u', 'origin', 'main']);
  git(workDir, ['checkout', '-b', 'feat/demo']);
  return { bareDir, workDir };
}

function startMockBridge(
  endpointFile,
  { writeEndpointImmediately = true, sessionStates = {}, watchUnsupported = false } = {},
) {
  const token = 'test-secret-token';
  const calls = [];
  const sessionCallbacks = new Map();
  let isWatchUnsupported = watchUnsupported;
  let seq = 0;
  let sessionCounter = 100;

  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ method: req.method, url: req.url, body });

    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/health') {
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          version: '0.5.4',
          hasSubagents: true,
          hasJobs: true,
          hasGoals: true,
          supportsPushCallback: true,
          supportsWatchReattach: true,
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/catalog') {
      res.end(
        JSON.stringify({
          ok: true,
          defaultPreset: 'deep-ptc',
          presets: [
            { id: 'standard', name: 'Standard', isDefault: false },
            { id: 'deep-ptc', name: 'Deep PTC', isDefault: true },
          ],
          permissionPresets: [
            { id: 'danger-full-access', name: 'danger-full-access' },
            { id: 'workspace-write', name: 'workspace-write' },
          ],
          models: {
            default: { provider: 'default-gw', model: 'default-m', reasoningEffort: 'medium' },
            groups: [
              {
                id: 'my-provider',
                name: 'My Provider',
                models: [
                  {
                    id: 'my-model',
                    name: 'My Model',
                    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'XHigh' }] },
                  },
                ],
              },
            ],
            failures: [],
          },
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/review/start') {
      const reused = Boolean(body.sessionId && !body.newSession);
      const sessionId = reused ? body.sessionId : `dsh-sess-${++sessionCounter}`;
      const afterSeq = seq++;
      if (body.callback) {
        sessionCallbacks.set(sessionId, body.callback);
      }
      res.end(
        JSON.stringify({
          ok: true,
          sessionId,
          workspaceId: 'ws-1',
          cwd: body.cwd,
          preset: body.preset ?? null,
          model: body.provider && body.model ? { provider: body.provider, model: body.model, reasoningEffort: body.reasoningEffort } : null,
          afterSeq,
          reused,
          pushRegistered: Boolean(body.callback),
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/review/wait') {
      const hasResponded = calls.some((c) => c.url === '/review/respond' && c.body.sessionId === body.sessionId);
      if (body.sessionId === 'dsh-sess-101' && !hasResponded) {
        res.end(
          JSON.stringify({
            ok: true,
            status: 'input_required',
            sessionId: body.sessionId,
            cursor: body.afterSeq + 1,
            pendingInput: ['question'],
            interaction: {
              interactionId: 'q-mock-1',
              kind: 'question',
              questions: [{ id: 'q1', question: 'Confirm fixing lint warning too?' }],
            },
            messages: [],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          ok: true,
          status: 'completed',
          sessionId: body.sessionId,
          cursor: body.afterSeq + 2,
          finalText: 'status: clean\nMerged to main and pushed.',
          turnEndReason: 'completed',
          messages: [{ seq: body.afterSeq + 2, role: 'assistant', text: 'status: clean\nMerged to main and pushed.' }],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/review/respond') {
      if (body.callback) {
        sessionCallbacks.set(body.sessionId, body.callback);
      }
      const hasCb = Boolean(body.callback || sessionCallbacks.has(body.sessionId));
      res.end(
        JSON.stringify({
          ok: true,
          resolved: 'question',
          interactionId: body.interactionId || 'q-mock-1',
          sessionId: body.sessionId,
          afterSeq: 10,
          pushRegistered: hasCb,
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/review/messages') {
      const state = sessionStates[body.sessionId] || {};
      res.end(
        JSON.stringify({
          ok: true,
          sessionId: body.sessionId,
          cursor: state.cursor ?? 5,
          agentRunning: state.agentRunning ?? Boolean(state.running),
          running: state.running ?? Boolean(state.activeGoal?.drivable),
          activeGoal: state.activeGoal ?? null,
          activeJobs: state.activeJobs ?? [],
          watcherActive: state.watcherActive ?? false,
          watcherState: state.watcherState ?? (state.watcherActive ? 'watching' : null),
          hasCallback: Boolean(state.hasCallback ?? sessionCallbacks.has(body.sessionId)),
          pendingDelivery: Boolean(state.pendingDelivery),
          messages: state.messages ?? [],
          finalText: state.finalText ?? '',
          turnEndReason: state.turnEndReason ?? null,
          unansweredQuestionCards: state.unansweredQuestionCards ?? [],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/review/watch') {
      if (isWatchUnsupported) {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', error: 'Unknown route POST /review/watch' }));
        return;
      }
      const effectiveCb = body.callback || sessionCallbacks.get(body.sessionId) || null;
      if (!effectiveCb) {
        res.statusCode = 400;
        res.end(JSON.stringify({ ok: false, code: 'BAD_REQUEST', error: 'callback is required' }));
        return;
      }
      sessionCallbacks.set(body.sessionId, effectiveCb);
      const state = (sessionStates[body.sessionId] ??= {});
      const wasWatching = Boolean(state.watcherActive);
      state.watcherActive = true;
      state.hasCallback = true;
      const watchAfterSeq = Number.isSafeInteger(body.afterSeq) ? body.afterSeq : state.cursor ?? 5;
      res.end(
        JSON.stringify({
          ok: true,
          sessionId: body.sessionId,
          alreadyWatching: wasWatching && body.force !== true,
          pushRegistered: true,
          watcherActive: true,
          afterSeq: watchAfterSeq,
          activeGoal: state.activeGoal ?? null,
          activeJobs: state.activeJobs ?? [],
          cursor: state.cursor ?? 5,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const writeEndpoint = () => {
        writeFileSync(endpointFile, JSON.stringify({ url: `http://127.0.0.1:${port}`, token, pid: process.pid }), 'utf8');
      };
      if (writeEndpointImmediately) writeEndpoint();
      resolve({
        calls,
        sessionStates,
        sessionCallbacks,
        setWatchUnsupported: (val) => {
          isWatchUnsupported = Boolean(val);
        },
        writeEndpoint,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function startMcpClient(env) {
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  return {
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    close: () =>
      new Promise((resolve) => {
        child.once('close', resolve);
        child.stdin.end();
      }),
  };
}

test('discoverDshExecutable resolves env and PATH dsh.cmd paths', () => {
  const envHit = discoverDshExecutable({
    platform: 'win32',
    env: { DSH_DESKTOP_EXE: 'X:\\Custom\\DeepSeek Harness.exe' },
    existsSyncFn: (p) => p === 'X:\\Custom\\DeepSeek Harness.exe',
  });
  assert.deepEqual(envHit, { exePath: 'X:\\Custom\\DeepSeek Harness.exe', source: 'env:DSH_DESKTOP_EXE' });

  const pathHit = discoverDshExecutable({
    platform: 'win32',
    env: { PATH: 'Z:\\dsh\\resources\\runtime\\cli\\bin' },
    pathDelimiter: ';',
    existsSyncFn: (p) =>
      p === 'Z:\\dsh\\resources\\runtime\\cli\\bin\\dsh.cmd' ||
      p === 'Z:\\dsh\\DeepSeek Harness.exe',
  });
  assert.deepEqual(pathHit, { exePath: 'Z:\\dsh\\DeepSeek Harness.exe', source: 'PATH:dsh.cmd' });
});

test('launchDshExecutable falls back from EACCES & ensureBridgeOnline polls until ready', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-launch-'));
  const endpointFile = join(tempRoot, 'endpoint.json');
  const bridge = await startMockBridge(endpointFile, { writeEndpointImmediately: false });

  try {
    const launchRes = await launchDshExecutable('C:\\dsh\\DeepSeek Harness.exe', {
      platform: 'win32',
      spawnFn: () => {
        const err = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      },
      execFileFn: (_f, _a, _o, cb) => cb(null, '', ''),
    });
    assert.equal(launchRes.method, 'shell-elevated');

    const online = await ensureBridgeOnline({
      autoLaunch: true,
      endpointFile,
      pollIntervalMs: 30,
      waitTimeoutMs: 3000,
      discoverFn: () => ({ exePath: 'C:\\dsh\\DeepSeek Harness.exe', source: 'test' }),
      launchFn: async (exePath) => {
        setTimeout(() => bridge.writeEndpoint(), 60);
        return { launched: true, method: 'spawn', exePath };
      },
    });
    assert.equal(online.launched, true);
    assert.equal(online.health.ok, true);
  } finally {
    await bridge.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MCP server supports MCP App resources/settings, strict per_task session isolation, and policy switching', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-mcp-'));
  const dataDir = join(tempRoot, 'plugin-data');
  const endpointFile = join(tempRoot, 'endpoint.json');
  mkdirSync(dataDir, { recursive: true });

  const { workDir } = createTempRepo(tempRoot);
  const bridge = await startMockBridge(endpointFile);
  const env = {
    PLUGIN_DATA: dataDir,
    DSH_ANTIGRAVITY_ENDPOINT: endpointFile,
    DSH_SIDECAR_ENDPOINT: join(tempRoot, 'offline-sidecar.json'),
  };
  const mcp = startMcpClient(env);

  try {
    const initRes = await mcp.call('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initRes.result.serverInfo.version, '0.5.4');
    assert.ok(initRes.result.capabilities.resources);
    assert.ok(initRes.result.capabilities.tools);

    // 1. MCP App resource & UI tools
    const resList = await mcp.call('resources/list', {});
    assert.equal(resList.result.resources[0].uri, 'ui://dsh-code-review/settings.html');
    const resRead = await mcp.call('resources/read', { uri: 'ui://dsh-code-review/settings.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resRead.result.contents[0].text, /DSH Review Settings/);

    const uiRes = await mcp.call('tools/call', { name: 'dsh_settings_ui', arguments: {} });
    assert.equal(uiRes.result.structuredContent.catalog.defaultPreset, 'deep-ptc');
    assert.equal(uiRes.result.structuredContent.settings.sessionReusePolicy, 'per_task');

    // Save settings via app tool -> subsequent dsh_review_start uses them automatically
    const saveRes = await mcp.call('tools/call', {
      name: 'dsh_app_save_settings',
      arguments: {
        preset: 'deep-ptc',
        provider: 'my-provider',
        model: 'my-model',
        reasoningEffort: 'xhigh',
        sessionReusePolicy: 'per_task',
      },
    });
    assert.equal(saveRes.result.structuredContent.settings.model, 'my-model');

    writeFileSync(join(workDir, 'app.js'), 'export const v = 1;\n', 'utf8');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'feat: add app.js']);

    // 2. Conv-1 on feat/demo gets session 101, and repeat review in Conv-1 reuses 101
    const c1r1 = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Task 1', conversationId: 'conv-1' },
        })
      ).result.content[0].text,
    );
    assert.equal(c1r1.sessionId, 'dsh-sess-101');
    assert.equal(c1r1.reused, false);
    assert.equal(c1r1.preset, 'deep-ptc');
    assert.deepEqual(c1r1.model, { provider: 'my-provider', model: 'my-model', reasoningEffort: 'xhigh' });

    const c1r2 = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Task 1 followup', conversationId: 'conv-1' },
        })
      ).result.content[0].text,
    );
    assert.equal(c1r2.sessionId, 'dsh-sess-101');
    assert.equal(c1r2.reused, true);

    // 3. DIFFERENT task (conv-2) in the EXACT SAME workspace & branch MUST get a NEW session (102)!
    const c2r1 = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Task 2', conversationId: 'conv-2' },
        })
      ).result.content[0].text,
    );
    assert.equal(c2r1.sessionId, 'dsh-sess-102');
    assert.equal(c2r1.reused, false);

    // 4. Omitting conversationId under per_task MUST also get a NEW session (103)!
    const noConv = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Ad-hoc task' },
        })
      ).result.content[0].text,
    );
    assert.equal(noConv.sessionId, 'dsh-sess-103');
    assert.equal(noConv.reused, false);

    // 5. Switching branch in conv-1 MUST get a NEW session (104)!
    git(workDir, ['checkout', '-b', 'feat/second']);
    const c1Branch2 = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Task 1b', conversationId: 'conv-1' },
        })
      ).result.content[0].text,
    );
    assert.equal(c1Branch2.sessionId, 'dsh-sess-104');
    assert.equal(c1Branch2.reused, false);

    // 6. always_new never reuses even in same conv+branch
    await mcp.call('tools/call', {
      name: 'dsh_app_save_settings',
      arguments: { sessionReusePolicy: 'always_new' },
    });
    const alwaysNew = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Task 1b repeat', conversationId: 'conv-1' },
        })
      ).result.content[0].text,
    );
    assert.equal(alwaysNew.sessionId, 'dsh-sess-105');
    assert.equal(alwaysNew.reused, false);

    // 7. Clear session mappings via app tool
    const clearedOne = (
      await mcp.call('tools/call', { name: 'dsh_app_clear_sessions', arguments: { sessionId: 'dsh-sess-101' } })
    ).result.structuredContent.sessions;
    assert.ok(!clearedOne.some((s) => s.sessionId === 'dsh-sess-101'));

    const clearedAll = (
      await mcp.call('tools/call', { name: 'dsh_app_clear_sessions', arguments: { all: true } })
    ).result.structuredContent.sessions;
    assert.equal(clearedAll.length, 0);

    // 8. Autonomous decision loop: dsh_review_wait returns input_required -> dsh_review_respond -> completed
    const toolsList = await mcp.call('tools/list', {});
    assert.ok(toolsList.result.tools.some((t) => t.name === 'dsh_review_respond'));

    const waitAsk = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_wait',
          arguments: { sessionId: 'dsh-sess-101', afterSeq: 0, repoPath: workDir },
        })
      ).result.content[0].text,
    );
    assert.equal(waitAsk.status, 'input_required');
    assert.equal(waitAsk.interaction.interactionId, 'q-mock-1');
    assert.match(waitAsk.nextAction, /dsh_review_respond/);

    const respondRes = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_respond',
          arguments: {
            sessionId: 'dsh-sess-101',
            interactionId: 'q-mock-1',
            answers: [{ id: 'q1', selected: [], custom: 'Yes, fix lint warning as well.' }],
          },
        })
      ).result.content[0].text,
    );
    assert.equal(respondRes.resolved, 'question');
    assert.match(respondRes.nextAction, /dsh_review_wait/);

    const waitAfterRespond = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_wait',
          arguments: { sessionId: 'dsh-sess-101', afterSeq: respondRes.afterSeq, repoPath: workDir },
        })
      ).result.content[0].text,
    );
    assert.equal(waitAfterRespond.status, 'completed');
  } finally {
    await mcp.close();
    await bridge.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('notifier sidecar resolves agentapi, handles /dsh-event with dedup/truncation, and MCP enables push mode when sidecar is online', async () => {
  const invLs = resolveAgentApiInvocation(
    { ANTIGRAVITY_AGENTAPI_EXE: 'C:\\Program Files\\App\\language_server.exe' },
    'win32',
  );
  assert.deepEqual(invLs, {
    command: 'C:\\Program Files\\App\\language_server.exe',
    prefixArgs: ['agentapi'],
    shell: false,
  });
  assert.deepEqual(resolveAgentApiInvocation({}, 'win32'), {
    command: 'agentapi.bat',
    prefixArgs: [],
    shell: true,
  });
  assert.deepEqual(resolveAgentApiInvocation({}, 'linux'), {
    command: 'agentapi',
    prefixArgs: [],
    shell: false,
  });

  const longMsg = formatPushMessage({
    event: 'completed',
    sessionId: 's-long',
    repoPath: '/repo',
    cursor: 99,
    finalText: 'A'.repeat(8000),
    warnings: ['residual job active'],
  });
  assert.equal(longMsg.title, 'DSH Code Review 已完成');
  assert.match(longMsg.content, /truncated/);
  assert.match(longMsg.content, /residual job active/);

  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-sidecar-'));
  const dataDir = join(tempRoot, 'plugin-data');
  const bridgeEndpoint = join(tempRoot, 'endpoint.json');
  const sidecarEndpoint = join(tempRoot, 'sidecar-endpoint.json');
  mkdirSync(dataDir, { recursive: true });

  const { workDir } = createTempRepo(tempRoot);
  const bridge = await startMockBridge(bridgeEndpoint);
  const sentMessages = [];
  const notifier = await createNotifierServer({
    endpointPath: sidecarEndpoint,
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-123',
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\App\\language_server.exe',
    },
    sendMessageFn: async (msg) => {
      sentMessages.push(msg);
      return { stdout: 'ok', stderr: '' };
    },
  });

  const mcp = startMcpClient({
    PLUGIN_DATA: dataDir,
    DSH_ANTIGRAVITY_ENDPOINT: bridgeEndpoint,
    DSH_SIDECAR_ENDPOINT: sidecarEndpoint,
  });

  try {
    // 1. Notifier health + /dsh-event + eventId dedup
    const unauthHealth = await fetch(`${notifier.endpoint.url}/health`);
    assert.equal(unauthHealth.status, 401);

    const healthRes = await fetch(`${notifier.endpoint.url}/health`, {
      headers: { Authorization: `Bearer ${notifier.endpoint.token}` },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, '0.5.4');
    assert.equal(healthJson.hasLsAddress, true);
    assert.equal(healthJson.hasCsrfToken, true);

    const pushEv1 = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${notifier.endpoint.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        eventId: 'evt-1',
        event: 'input_required',
        conversationId: 'conv-push',
        sessionId: 'dsh-sess-101',
        repoPath: workDir,
        interaction: { interactionId: 'q-1', kind: 'question', questions: [{ id: 'q1', question: 'Confirm?' }] },
      }),
    });
    assert.equal(pushEv1.status, 200);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].title, 'DSH Code Review 需要决策');
    assert.match(sentMessages[0].content, /dsh_review_respond/);

    const pushEvDup = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${notifier.endpoint.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        eventId: 'evt-1',
        event: 'input_required',
        conversationId: 'conv-push',
        sessionId: 'dsh-sess-101',
      }),
    });
    const dupJson = await pushEvDup.json();
    assert.equal(dupJson.duplicate, true);
    assert.equal(sentMessages.length, 1);

    // 2. MCP dsh_health reports sidecar online
    await mcp.call('initialize', { protocolVersion: '2025-03-26' });
    const mcpHealth = JSON.parse(
      (await mcp.call('tools/call', { name: 'dsh_health', arguments: {} })).result.content[0].text,
    );
    assert.equal(mcpHealth.sidecar.ok, true);

    // 3. MCP dsh_review_start enables Push Mode automatically when sidecar & conversationId exist
    const startPush = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Push task', conversationId: 'conv-push' },
        })
      ).result.content[0].text,
    );
    assert.equal(startPush.deliveryMode, 'push');
    assert.equal(startPush.pushActive, true);
    assert.equal(startPush.pushRegistered, true);
    assert.match(startPush.nextAction, /不要调用 dsh_review_wait/);

    const startCall = bridge.calls.findLast((c) => c.url === '/review/start');
    assert.equal(startCall.body.callback.conversationId, 'conv-push');
    assert.equal(startCall.body.callback.url, `${notifier.endpoint.url}/dsh-event`);
    assert.equal(startCall.body.callback.sidecarEndpointPath, sidecarEndpoint);

    // 4. dsh_review_respond re-arms push callback automatically
    const respondPush = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_respond',
          arguments: { sessionId: startPush.sessionId, interactionId: 'q-1', replyText: 'Proceed' },
        })
      ).result.content[0].text,
    );
    assert.equal(respondPush.deliveryMode, 'push');
    assert.equal(respondPush.pushActive, true);
    assert.match(respondPush.nextAction, /不要调用 dsh_review_wait/);

    // 5. Explicit waitMode: 'wait' bypasses push cleanly
    const forcedWait = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Wait task', conversationId: 'conv-push', waitMode: 'wait' },
        })
      ).result.content[0].text,
    );
    assert.equal(forcedWait.deliveryMode, 'wait');
    assert.equal(forcedWait.pushActive, false);
    assert.equal(forcedWait.pushUnavailableReason, 'forced_wait');

    await notifier.close();
    assert.equal(existsSync(sidecarEndpoint), false);

    // 6. Regression test: spawning `node notifier.mjs` via relative arg in sidecar dir works on Windows drive-case paths
    const spawnedEndpoint = join(tempRoot, 'spawned-sidecar-endpoint.json');
    const sidecarDir = join(REPO_ROOT, 'antigravity-plugin', 'sidecars', 'notifier');
    const spawned = spawn(process.execPath, ['notifier.mjs'], {
      cwd: sidecarDir,
      env: {
        ...process.env,
        DSH_SIDECAR_ENDPOINT: spawnedEndpoint,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45679',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-spawn',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const waitEpDeadline = Date.now() + 5000;
      let parsedEp = null;
      while (Date.now() < waitEpDeadline) {
        if (existsSync(spawnedEndpoint)) {
          try {
            const candidate = JSON.parse(readFileSync(spawnedEndpoint, 'utf8'));
            if (candidate?.url && candidate?.token) {
              parsedEp = candidate;
              break;
            }
          } catch {
            /* wait for atomic rename completion */
          }
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(parsedEp, 'spawned notifier.mjs must write sidecar-endpoint.json');

      const spawnedHealthRes = await fetch(`${parsedEp.url}/health`, {
        headers: { Authorization: `Bearer ${parsedEp.token}` },
      });
      assert.equal(spawnedHealthRes.status, 200);
      const spawnedHealth = await spawnedHealthRes.json();
      assert.equal(spawnedHealth.ok, true);
      assert.equal(spawnedHealth.hasLsAddress, true);
    } finally {
      await new Promise((resolveExit) => {
        if (spawned.exitCode !== null || spawned.killed) {
          resolveExit();
          return;
        }
        spawned.once('exit', resolveExit);
        spawned.kill();
      });
      if (process.platform !== 'win32') {
        assert.equal(existsSync(spawnedEndpoint), false);
      }
    }
  } finally {
    await mcp.close();
    await notifier.close();
    await bridge.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('notifier shares an in-flight send between concurrent callbacks for the same event', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-dsh-notifier-dedupe-'));
  const { promise: bothReceived, resolve: markReceived } = Promise.withResolvers();
  const { promise: sendFinished, resolve: finishSend } = Promise.withResolvers();
  let receipts = 0;
  let sends = 0;
  const notifier = await createNotifierServer({
    endpointPath: join(root, 'endpoint.json'),
    logger: {
      info(line) {
        if (line.includes('incoming /dsh-event') && ++receipts === 2) markReceived();
      },
    },
    async sendMessageFn() {
      sends += 1;
      await sendFinished;
    },
  });
  t.after(async () => {
    finishSend();
    await notifier.close();
    rmSync(root, { recursive: true, force: true });
  });
  const post = () => fetch(`${notifier.endpoint.url}/dsh-event`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${notifier.endpoint.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: 'conv-replay', sessionId: 'sess-replay', event: 'completed', eventId: 'evt-replay' }),
    signal: AbortSignal.timeout(3000),
  });
  const replies = Promise.all([post(), post()]);
  await Promise.race([bothReceived, replies]);
  finishSend();
  const [first, second] = await replies;
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const confirmations = await Promise.all([first.json(), second.json()]);
  assert.equal(sends, 1);
  assert.equal(confirmations.filter((confirmation) => confirmation.duplicate).length, 1);
});

test('notifier logs structured events, surfaces sanitized HTTP 500 details, and redacts secrets', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-notifier-log-'));
  const sidecarEndpoint = join(tempRoot, 'sidecar-endpoint.json');
  const bearerSecret = 'notifier-secret-token-xyz-12345';
  const csrfSecret = 'csrf-secret-value-999-abcde';
  const suppliedBadSecret = 'supplied-bad-token-777';
  const otherBearerSecret = 'other-bearer-token-888';
  const logs = { info: [], warn: [], error: [] };
  const logger = {
    info: (line) => logs.info.push(line),
    warn: (line) => logs.warn.push(line),
    error: (line) => logs.error.push(line),
  };

  let failNextSend = false;
  let nextSendError = null;
  const notifier = await createNotifierServer({
    token: bearerSecret,
    endpointPath: sidecarEndpoint,
    sendTimeoutMs: 5000,
    logger,
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
      ANTIGRAVITY_CSRF_TOKEN: csrfSecret,
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\App\\language_server.exe',
    },
    sendMessageFn: async (msg) => {
      if (failNextSend) {
        failNextSend = false;
        throw nextSendError(msg);
      }
      return { stdout: 'ok', stderr: '' };
    },
  });

  try {
    // 1. Unauthorized (401) logs warn with method and path, never supplied token
    const unauthRes = await fetch(`${notifier.endpoint.url}/health`, {
      headers: { Authorization: `Bearer ${suppliedBadSecret}` },
    });
    assert.equal(unauthRes.status, 401);
    assert.ok(logs.warn.some((l) => l.includes('unauthorized') && l.includes('method=GET') && l.includes('path=/health')));

    // 2. Invalid /dsh-event (400): malformed JSON and missing required fields
    const badJsonRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);
    assert.ok(logs.warn.some((l) => l.includes('invalid /dsh-event') && l.includes('Invalid JSON body')));

    const missingFieldsRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: 'evt-bad', sessionId: 'sess-1' }),
    });
    assert.equal(missingFieldsRes.status, 400);
    assert.ok(
      logs.warn.some((l) => l.includes('invalid /dsh-event') && l.includes('conversationId, sessionId, and event are required')),
    );

    // 3. Receipt + sendMessageFn success (durationMs) + duplicate skip
    const okRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'evt-ok-1',
        event: 'completed',
        sessionId: 'sess-log-1',
        conversationId: 'conv-log-1',
        finalText: 'Everything passed',
      }),
    });
    assert.equal(okRes.status, 200);
    assert.ok(
      logs.info.some(
        (l) =>
          l.includes('incoming /dsh-event') &&
          l.includes('eventId=evt-ok-1') &&
          l.includes('event=completed') &&
          l.includes('sessionId=sess-log-1') &&
          l.includes('conversationId=conv-log-1') &&
          /contentLen=\d+/.test(l),
      ),
    );
    assert.ok(
      logs.info.some(
        (l) =>
          l.includes('sendMessage succeeded') &&
          l.includes('eventId=evt-ok-1') &&
          l.includes('event=completed') &&
          l.includes('sessionId=sess-log-1') &&
          l.includes('conversationId=conv-log-1') &&
          /durationMs=\d+/.test(l),
      ),
    );

    const dupRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'evt-ok-1',
        event: 'completed',
        sessionId: 'sess-log-1',
        conversationId: 'conv-log-1',
      }),
    });
    assert.equal(dupRes.status, 200);
    assert.equal((await dupRes.json()).duplicate, true);
    assert.ok(
      logs.info.some(
        (l) =>
          l.includes('duplicate /dsh-event skipped') &&
          l.includes('eventId=evt-ok-1') &&
          l.includes('event=completed') &&
          l.includes('sessionId=sess-log-1') &&
          l.includes('conversationId=conv-log-1'),
      ),
    );

    // 4. sendMessageFn failure surfaces sanitized HTTP 500 details, logs stderr/code/signal/killed/stdout/durationMs,
    //    omits huge content CLI args, and does NOT leak secrets or mark eventId as seen
    failNextSend = true;
    const cliContentMarker = 'SECRET_CLI_CONTENT_MARKER_SHOULD_NOT_APPEAR_' + 'Z'.repeat(120);
    const longStderrTail = 'E'.repeat(500);
    const rawStderr = `dial tcp 127.0.0.1:45678: connection refused\r\nAuthorization: Bearer ${otherBearerSecret}\ntoken=${bearerSecret} csrf=${csrfSecret} ${longStderrTail}`;
    nextSendError = (msg) => {
      const cmd = `C:\\App\\language_server.exe agentapi send-message --title ${msg.title} ${msg.conversationId} ${msg.content}`;
      return Object.assign(new Error(`Command failed: ${cmd}\n${rawStderr}`), {
        cmd,
        code: 2,
        signal: 'SIGTERM',
        killed: true,
        stderr: rawStderr,
        stdout: `partial stdout\ncurl -H "Authorization: Bearer ${otherBearerSecret}" csrf=${csrfSecret}`,
      });
    };

    const failRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'evt-fail-1',
        event: 'completed',
        sessionId: 'sess-log-1',
        conversationId: 'conv-log-1',
        finalText: cliContentMarker,
      }),
    });
    assert.equal(failRes.status, 500);
    const failText = await failRes.text();
    const failJson = JSON.parse(failText);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.exitCode, 2);
    assert.equal(failJson.signal, 'SIGTERM');
    assert.ok(typeof failJson.stderr === 'string' && failJson.stderr.length <= 400);
    assert.match(failJson.stderr, /dial tcp 127\.0\.0\.1:45678: connection refused/);
    assert.match(failJson.stderr, /Bearer \[REDACTED\]/);
    assert.match(failJson.error, /dial tcp 127\.0\.0\.1:45678: connection refused/);
    assert.ok(!failText.includes(bearerSecret));
    assert.ok(!failText.includes(csrfSecret));
    assert.ok(!failText.includes(otherBearerSecret));
    assert.ok(!failText.includes('SECRET_CLI_CONTENT_MARKER_SHOULD_NOT_APPEAR_'));

    const failLogLine = logs.error.find((l) => l.includes('sendMessage failed') && l.includes('eventId=evt-fail-1'));
    assert.ok(failLogLine, 'error log must include sendMessage failed for evt-fail-1');
    assert.match(failLogLine, /event=completed/);
    assert.match(failLogLine, /sessionId=sess-log-1/);
    assert.match(failLogLine, /conversationId=conv-log-1/);
    assert.match(failLogLine, /durationMs=\d+/);
    assert.match(failLogLine, /code=2/);
    assert.match(failLogLine, /signal=SIGTERM/);
    assert.match(failLogLine, /killed=true/);
    assert.match(failLogLine, /error=/);
    assert.match(failLogLine, /stderr=/);
    assert.match(failLogLine, /stdout=/);
    assert.match(failLogLine, /partial stdout/);

    // Failed eventId must NOT be deduplicated on retry
    const retryRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'evt-fail-1',
        event: 'completed',
        sessionId: 'sess-log-1',
        conversationId: 'conv-log-1',
        finalText: 'Retry succeeds',
      }),
    });
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.delivered, true);
    assert.equal(retryJson.duplicate, undefined);

    // 5. Unexpected handler error in outer catch block logs error with statusCode, code, concise error
    const tooLargeRes = await fetch(`${notifier.endpoint.url}/dsh-event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerSecret}`, 'Content-Type': 'application/json' },
      body: 'x'.repeat(2 * 1024 * 1024 + 32),
    });
    assert.equal(tooLargeRes.status, 413);
    assert.ok(
      logs.error.some(
        (l) =>
          l.includes('request handler error') &&
          l.includes('statusCode=413') &&
          l.includes('code=INTERNAL_ERROR') &&
          l.includes('Request body too large'),
      ),
    );

    // 6. All log lines are properly formatted, single-line, and leak zero secrets or CLI content args
    const allLogs = [...logs.info, ...logs.warn, ...logs.error];
    assert.ok(allLogs.length >= 8);
    for (const line of allLogs) {
      assert.match(line, /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[dsh-code-review\/notifier\] \[(info|warn|error)\] /);
      assert.ok(!/[\r\n]/.test(line), `Log line must not contain CR/LF: ${line}`);
      assert.ok(!line.includes(bearerSecret), 'Log must never leak notifier bearer token');
      assert.ok(!line.includes(csrfSecret), 'Log must never leak ANTIGRAVITY_CSRF_TOKEN');
      assert.ok(!line.includes(suppliedBadSecret), 'Log must never leak supplied bearer token');
      assert.ok(!line.includes(otherBearerSecret), 'Log must never leak arbitrary Bearer tokens');
      assert.ok(!line.includes('SECRET_CLI_CONTENT_MARKER_SHOULD_NOT_APPEAR_'), 'Log must not dump content CLI arg');
    }

    // 7. Default sendMessage ENOENT surfaces actionable 500 error and logs code=ENOENT
    const missingEndpoint = join(tempRoot, 'missing-sidecar-endpoint.json');
    const missingLogs = { info: [], warn: [], error: [] };
    const defaultFailNotifier = await createNotifierServer({
      endpointPath: missingEndpoint,
      sendTimeoutMs: 250,
      logger: {
        info: (l) => missingLogs.info.push(l),
        warn: (l) => missingLogs.warn.push(l),
        error: (l) => missingLogs.error.push(l),
      },
      env: {
        ANTIGRAVITY_AGENTAPI_EXE: join(tempRoot, 'nonexistent-agentapi.exe'),
      },
    });
    try {
      const enoentRes = await fetch(`${defaultFailNotifier.endpoint.url}/dsh-event`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${defaultFailNotifier.endpoint.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          eventId: 'evt-enoent',
          event: 'completed',
          sessionId: 'sess-enoent',
          conversationId: 'conv-enoent',
          finalText: 'ENOENT_CONTENT_MARKER_' + 'Q'.repeat(100),
        }),
      });
      assert.equal(enoentRes.status, 500);
      const enoentJson = await enoentRes.json();
      assert.equal(enoentJson.ok, false);
      assert.equal(enoentJson.code, 'ENOENT');
      assert.match(enoentJson.error, /ENOENT/);
      assert.ok(!enoentJson.error.includes('ENOENT_CONTENT_MARKER_'));
      assert.ok(missingLogs.error.some((l) => l.includes('code=ENOENT') && !l.includes('ENOENT_CONTENT_MARKER_')));
    } finally {
      await defaultFailNotifier.close();
    }
  } finally {
    await notifier.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('formatPushMessage warns on activeJobs idle pause and keeps completed title when activeJobs is empty', () => {
  const pausedMsg = formatPushMessage({
    event: 'completed',
    sessionId: 'sess-active-jobs',
    repoPath: '/repo/demo',
    cursor: 42,
    activeJobs: [{ id: 'job-1', status: 'running', command: 'npm test' }],
    finalText: 'Waiting for background test runner...',
  });
  assert.equal(pausedMsg.title, 'DSH Code Review 阶段静默（存在未结束后台任务）');
  assert.doesNotMatch(pausedMsg.title, /已完成/);
  assert.match(pausedMsg.content, /activeJobs/);
  assert.match(pausedMsg.content, /严禁.*并发/);
  assert.match(pausedMsg.content, /dsh_review_messages\(sessionId="sess-active-jobs"\)/);

  const cleanMsg = formatPushMessage({
    event: 'completed',
    sessionId: 'sess-done',
    repoPath: '/repo/demo',
    cursor: 43,
    activeJobs: [],
    finalText: 'status: clean',
  });
  assert.equal(cleanMsg.title, 'DSH Code Review 已完成');
});

test('dsh_review_messages auto-reattaches push via /review/watch when active & detached, and dsh_review_watch registers callback', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-watch-'));
  const dataDir = join(tempRoot, 'plugin-data');
  const bridgeEndpoint = join(tempRoot, 'endpoint.json');
  const sidecarEndpoint = join(tempRoot, 'sidecar-endpoint.json');
  mkdirSync(dataDir, { recursive: true });

  const { workDir } = createTempRepo(tempRoot);
  const bridge = await startMockBridge(bridgeEndpoint);
  const notifier = await createNotifierServer({
    endpointPath: sidecarEndpoint,
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45678',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-watch',
      ANTIGRAVITY_AGENTAPI_EXE: 'C:\\App\\language_server.exe',
    },
    sendMessageFn: async () => ({ stdout: 'ok', stderr: '' }),
  });

  const mcp = startMcpClient({
    PLUGIN_DATA: dataDir,
    DSH_ANTIGRAVITY_ENDPOINT: bridgeEndpoint,
    DSH_SIDECAR_ENDPOINT: sidecarEndpoint,
  });

  try {
    await mcp.call('initialize', { protocolVersion: '2025-03-26' });

    const toolsList = await mcp.call('tools/list', {});
    const msgTool = toolsList.result.tools.find((t) => t.name === 'dsh_review_messages');
    const watchTool = toolsList.result.tools.find((t) => t.name === 'dsh_review_watch');
    assert.ok(msgTool?.inputSchema?.properties?.ensurePush);
    assert.ok(msgTool?.inputSchema?.properties?.conversationId);
    assert.ok(watchTool, 'tools/list must include dsh_review_watch');
    assert.deepEqual(watchTool.inputSchema.required, ['sessionId']);

    writeFileSync(join(workDir, 'watch.js'), 'export const w = 1;\n', 'utf8');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'feat: add watch.js']);

    // Seed stored session metadata via dsh_review_start
    const started = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_start',
          arguments: { repoPath: workDir, taskSummary: 'Watch recovery test', conversationId: 'conv-watch-1' },
        })
      ).result.content[0].text,
    );
    assert.equal(started.sessionId, 'dsh-sess-101');

    // (b1) activeGoal.drivable === true & watcherActive === false -> auto-reattach via /review/watch
    bridge.sessionStates['dsh-sess-101'] = {
      running: true,
      agentRunning: false,
      activeGoal: { id: 'goal-1', phase: 'active', activation: 'armed', roundsStarted: 1, maxGoalRounds: 5, drivable: true },
      activeJobs: [],
      watcherActive: false,
      cursor: 24,
      messages: [{ seq: 24, role: 'assistant', text: 'Goal round 2 starting' }],
    };

    const msgRes1 = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_messages',
          arguments: { sessionId: 'dsh-sess-101' },
        })
      ).result.content[0].text,
    );
    assert.equal(msgRes1.reattachedPush, true);
    assert.equal(msgRes1.watcherActive, true);
    assert.equal(msgRes1.activeGoal.drivable, true);
    assert.match(msgRes1.nextAction, /严禁/);
    assert.match(msgRes1.nextAction, /dsh_review_cancel/);

    const watchCalls1 = bridge.calls.filter((c) => c.url === '/review/watch');
    assert.equal(watchCalls1.length, 1);
    assert.equal(watchCalls1[0].body.sessionId, 'dsh-sess-101');
    assert.equal(watchCalls1[0].body.afterSeq, 24);
    assert.equal(watchCalls1[0].body.callback.conversationId, 'conv-watch-1');
    assert.equal(watchCalls1[0].body.callback.url, `${notifier.endpoint.url}/dsh-event`);
    assert.equal(watchCalls1[0].body.callback.repoPath, workDir);

    // (b2) ensurePush: false skips /review/watch even when activeJobs/goal active & watcherActive === false
    bridge.sessionStates['dsh-sess-102'] = {
      running: false,
      activeGoal: { id: 'goal-2', phase: 'active', activation: 'armed', drivable: true },
      activeJobs: [{ id: 'j-9', status: 'running' }],
      watcherActive: false,
      cursor: 30,
      messages: [],
    };
    const msgNoReattach = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_messages',
          arguments: { sessionId: 'dsh-sess-102', ensurePush: false },
        })
      ).result.content[0].text,
    );
    assert.equal(msgNoReattach.reattachedPush, undefined);
    assert.equal(msgNoReattach.watcherActive, false);
    assert.match(msgNoReattach.nextAction, /严禁/);
    assert.match(msgNoReattach.nextAction, /dsh_review_watch/);
    assert.equal(bridge.calls.filter((c) => c.url === '/review/watch').length, 1);

    // (c) Explicit dsh_review_watch registers push callback with conversationId, afterSeq, repoPath, force
    const explicitWatch = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_watch',
          arguments: {
            sessionId: 'dsh-sess-102',
            conversationId: 'conv-explicit',
            repoPath: workDir,
            afterSeq: 30,
            force: true,
          },
        })
      ).result.content[0].text,
    );
    assert.equal(explicitWatch.deliveryMode, 'push');
    assert.equal(explicitWatch.pushActive, true);
    assert.equal(explicitWatch.pushRegistered, true);
    assert.equal(explicitWatch.watcherActive, true);
    assert.match(explicitWatch.nextAction, /严禁/);
    assert.match(explicitWatch.nextAction, /不要调用 dsh_review_wait/);

    const lastWatchCall = bridge.calls.findLast((c) => c.url === '/review/watch');
    assert.equal(lastWatchCall.body.sessionId, 'dsh-sess-102');
    assert.equal(lastWatchCall.body.afterSeq, 30);
    assert.equal(lastWatchCall.body.force, true);
    assert.equal(lastWatchCall.body.callback.conversationId, 'conv-explicit');
    assert.equal(lastWatchCall.body.callback.repoPath, workDir);

    // Settled session does not reattach or emit active nextAction
    bridge.sessionStates['dsh-sess-103'] = {
      running: false,
      activeGoal: null,
      activeJobs: [],
      watcherActive: false,
      cursor: 40,
      messages: [],
    };
    const settledMsg = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_messages',
          arguments: { sessionId: 'dsh-sess-103', conversationId: 'conv-settled' },
        })
      ).result.content[0].text,
    );
    assert.equal(settledMsg.reattachedPush, undefined);
    assert.equal(settledMsg.nextAction, undefined);

    // Older bridge returning 404 on /review/watch does not fail dsh_review_messages
    bridge.setWatchUnsupported(true);
    bridge.sessionStates['dsh-sess-104'] = {
      running: true,
      activeGoal: null,
      activeJobs: [],
      watcherActive: false,
      cursor: 7,
      messages: [],
    };
    const oldBridgeMsgCall = await mcp.call('tools/call', {
      name: 'dsh_review_messages',
      arguments: { sessionId: 'dsh-sess-104', conversationId: 'conv-old' },
    });
    assert.equal(oldBridgeMsgCall.result.isError, undefined);
    const oldBridgeMsg = JSON.parse(oldBridgeMsgCall.result.content[0].text);
    assert.equal(oldBridgeMsg.reattachedPush, false);
    assert.equal(oldBridgeMsg.reattachReason, 'bridge_no_watch_reattach');
    assert.match(oldBridgeMsg.nextAction, /严禁/);
    assert.match(oldBridgeMsg.nextAction, /dsh_review_wait/);

    // Older bridge returning 404 on dsh_review_watch falls back cleanly to wait mode
    const oldBridgeWatch = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_watch',
          arguments: { sessionId: 'dsh-sess-104', conversationId: 'conv-old', afterSeq: 7 },
        })
      ).result.content[0].text,
    );
    assert.equal(oldBridgeWatch.deliveryMode, 'wait');
    assert.equal(oldBridgeWatch.pushActive, false);
    assert.equal(oldBridgeWatch.pushUnavailableReason, 'bridge_no_watch_reattach');
    assert.match(oldBridgeWatch.nextAction, /dsh_review_wait/);

    // Offline sidecar on dsh_review_messages (even when bridge has hasCallback: true) must NOT call /review/watch or report reattachedPush: true
    bridge.setWatchUnsupported(false);
    await notifier.close();

    bridge.sessionStates['dsh-sess-offline-cb'] = {
      running: true,
      activeGoal: { id: 'goal-offline', phase: 'active', activation: 'armed', drivable: true },
      activeJobs: [],
      watcherActive: false,
      hasCallback: true,
      cursor: 15,
      messages: [],
    };
    const watchCountBeforeOffline = bridge.calls.filter((c) => c.url === '/review/watch').length;
    const offlineMsgs = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_messages',
          arguments: { sessionId: 'dsh-sess-offline-cb', conversationId: 'conv-offline' },
        })
      ).result.content[0].text,
    );
    assert.equal(bridge.calls.filter((c) => c.url === '/review/watch').length, watchCountBeforeOffline);
    assert.equal(offlineMsgs.reattachedPush, false);
    assert.equal(offlineMsgs.watcherActive, false);
    assert.ok(offlineMsgs.reattachReason);
    assert.match(offlineMsgs.nextAction, /严禁/);
    assert.match(offlineMsgs.nextAction, /dsh_review_wait/);

    // Also when conversationId is omitted + hasCallback: true + Sidecar offline, must NOT reuse stale callback
    const offlineMsgsNoConv = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_messages',
          arguments: { sessionId: 'dsh-sess-offline-cb' },
        })
      ).result.content[0].text,
    );
    assert.equal(bridge.calls.filter((c) => c.url === '/review/watch').length, watchCountBeforeOffline);
    assert.equal(offlineMsgsNoConv.reattachedPush, false);
    assert.equal(offlineMsgsNoConv.watcherActive, false);
    assert.match(offlineMsgsNoConv.nextAction, /dsh_review_wait/);

    // Offline sidecar on dsh_review_watch falls back cleanly to wait mode
    const offlineWatch = JSON.parse(
      (
        await mcp.call('tools/call', {
          name: 'dsh_review_watch',
          arguments: { sessionId: 'dsh-sess-102', conversationId: 'conv-explicit', afterSeq: 30 },
        })
      ).result.content[0].text,
    );
    assert.equal(offlineWatch.deliveryMode, 'wait');
    assert.equal(offlineWatch.pushActive, false);
    assert.match(offlineWatch.nextAction, /dsh_review_wait/);
  } finally {
    await mcp.close();
    await notifier.close();
    await bridge.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

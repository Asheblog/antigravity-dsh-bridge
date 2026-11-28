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

function startMockBridge(endpointFile, { writeEndpointImmediately = true } = {}) {
  const token = 'test-secret-token';
  const calls = [];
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
          version: '0.5.0',
          hasSubagents: true,
          hasJobs: true,
          supportsPushCallback: true,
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
      const rememberedCb = calls
        .slice()
        .reverse()
        .find((c) => c.url === '/review/start' && c.body?.callback)?.body?.callback;
      const hasCb = Boolean(body.callback || rememberedCb);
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
      resolve({ calls, writeEndpoint, close: () => new Promise((r) => server.close(r)) });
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

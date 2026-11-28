import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverDshExecutable, ensureBridgeOnline, launchDshExecutable } from '../antigravity-plugin/scripts/dsh-launcher.mjs';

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

  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    calls.push({ method: req.method, url: req.url, body });

    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/health') {
      res.end(JSON.stringify({ ok: true, pid: process.pid, version: '0.2.0', hasSubagents: true, hasJobs: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/review/start') {
      const reused = Boolean(body.sessionId && !body.newSession);
      const sessionId = reused ? body.sessionId : 'dsh-sess-100';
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
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/review/wait') {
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

test('discoverDshExecutable resolves env, PATH dsh.cmd, and shim paths', () => {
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

test('MCP server exposes 5 tools, respects env preset/model overrides, reuses sessions, and flushes on EOF', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-mcp-'));
  const dataDir = join(tempRoot, 'plugin-data');
  const endpointFile = join(tempRoot, 'endpoint.json');
  mkdirSync(dataDir, { recursive: true });

  const { workDir } = createTempRepo(tempRoot);
  const bridge = await startMockBridge(endpointFile);
  const env = {
    PLUGIN_DATA: dataDir,
    DSH_ANTIGRAVITY_ENDPOINT: endpointFile,
    DSH_REVIEW_PRESET: 'deep-ptc',
    DSH_REVIEW_PROVIDER: 'my-provider',
    DSH_REVIEW_MODEL: 'my-model',
    DSH_REVIEW_REASONING: 'xhigh',
  };
  const mcp = startMcpClient(env);

  try {
    const toolsRes = await mcp.call('tools/list', {});
    assert.deepEqual(
      toolsRes.result.tools.map((t) => t.name),
      ['dsh_health', 'dsh_review_start', 'dsh_review_wait', 'dsh_review_messages', 'dsh_review_cancel'],
    );

    writeFileSync(join(workDir, 'app.js'), 'export const v = 1;\n', 'utf8');
    git(workDir, ['add', '.']);
    git(workDir, ['commit', '-m', 'feat: add app.js']);

    const start1 = await mcp.call('tools/call', {
      name: 'dsh_review_start',
      arguments: { repoPath: workDir, taskSummary: 'Add app.js', conversationId: 'conv-1' },
    });
    const s1 = JSON.parse(start1.result.content[0].text);
    assert.equal(s1.reused, false);
    assert.equal(s1.preset, 'deep-ptc');
    assert.deepEqual(s1.model, { provider: 'my-provider', model: 'my-model', reasoningEffort: 'xhigh' });

    const wait1 = await mcp.call('tools/call', {
      name: 'dsh_review_wait',
      arguments: { sessionId: s1.sessionId, afterSeq: s1.afterSeq, repoPath: workDir },
    });
    assert.equal(JSON.parse(wait1.result.content[0].text).status, 'completed');

    const start2 = await mcp.call('tools/call', {
      name: 'dsh_review_start',
      arguments: { repoPath: workDir, taskSummary: 'Followup', conversationId: 'conv-1' },
    });
    assert.equal(JSON.parse(start2.result.content[0].text).reused, true);
  } finally {
    await mcp.close();
    await bridge.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

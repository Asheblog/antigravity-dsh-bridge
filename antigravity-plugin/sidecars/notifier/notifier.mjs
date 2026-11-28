import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '0.5.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_FINAL_TEXT_CHARS = 6000;
const MAX_SEEN_EVENT_IDS = 500;

export function defaultSidecarEndpointPath() {
  if (process.env.DSH_SIDECAR_ENDPOINT) return process.env.DSH_SIDECAR_ENDPOINT;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'dsh-code-review', 'sidecar-endpoint.json');
}

export function resolveAgentApiInvocation(env = process.env, platform = process.platform) {
  const exe = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  if (exe) {
    const base = basename(exe);
    if (/^language_server(\.exe)?$/i.test(base)) {
      return { command: exe, prefixArgs: ['agentapi'], shell: false };
    }
    return { command: exe, prefixArgs: [], shell: false };
  }
  if (platform === 'win32') {
    return { command: 'agentapi.bat', prefixArgs: [], shell: true };
  }
  return { command: 'agentapi', prefixArgs: [], shell: false };
}

function truncateText(text, maxChars = MAX_FINAL_TEXT_CHARS) {
  if (typeof text !== 'string' || !text) return '';
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.65));
  const tail = text.slice(-Math.floor(maxChars * 0.25));
  return `${head}\n\n... [truncated ${text.length - head.length - tail.length} chars; call dsh_review_messages for full log] ...\n\n${tail}`;
}

export function formatPushMessage(payload = {}) {
  const event = payload.event || payload.status || 'completed';
  const sessionId = payload.sessionId || '';
  const repoPath = payload.repoPath || '';
  const cursor = payload.cursor ?? payload.afterSeq ?? -1;

  if (event === 'input_required') {
    const interaction = payload.interaction || {};
    const interactionId = interaction.interactionId || '';
    const kind = interaction.kind || (Array.isArray(payload.pendingInput) ? payload.pendingInput[0] : 'question');
    const lines = [
      `DeepSeek Harness Desktop 在代码评审途中发起了交互确认（status: input_required）。`,
      `- sessionId: \`${sessionId}\``,
      ...(repoPath ? [`- repoPath: \`${repoPath}\``] : []),
      ...(interactionId ? [`- interactionId: \`${interactionId}\``] : []),
      `- kind: \`${kind}\``,
      '',
      '### 交互详情',
      '```json',
      truncateText(JSON.stringify(interaction, null, 2), 3500),
      '```',
    ];
    if (payload.finalText) {
      lines.push('', '### 最近回复摘要', truncateText(payload.finalText, 1500));
    }
    lines.push(
      '',
      `### 请立即处理`,
      `请由 Antigravity 结合当前任务目标与工程最佳实践直接替用户做出决策，立即调用 \`dsh_review_respond(sessionId="${sessionId}"${interactionId ? `, interactionId="${interactionId}"` : ''}, ...)\` 提交选择或批准（不要把常规技术决策转抛给用户，除非缺少外部密钥/账号或涉及任务外不可逆破坏操作）。`,
    );
    return {
      title: 'DSH Code Review 需要决策',
      content: lines.join('\n'),
    };
  }

  const lines = [
    `DeepSeek Harness Desktop 已完成本次代码评审与交付任务（status: completed）。`,
    `- sessionId: \`${sessionId}\``,
    ...(repoPath ? [`- repoPath: \`${repoPath}\``] : []),
    `- cursor: ${cursor}`,
  ];
  if (Array.isArray(payload.warnings) && payload.warnings.length > 0) {
    lines.push(`- warnings: ${payload.warnings.join('; ')}`);
  }
  if (Array.isArray(payload.activeJobs) && payload.activeJobs.length > 0) {
    lines.push(`- activeJobs (remaining when settled): ${JSON.stringify(payload.activeJobs)}`);
  }
  lines.push(
    '',
    '### DSH 最终输出',
    payload.finalText ? truncateText(payload.finalText, MAX_FINAL_TEXT_CHARS) : '(无文本输出，可调用 dsh_review_messages 查看详细历史)',
    '',
    '### 请核验并向用户汇报',
    `1. 在 \`${repoPath || '.'}\` 核查 \`git status\` 与 \`git log -n 3 --oneline\`（如需完整记录可调 \`dsh_review_messages(sessionId="${sessionId}")\`）；`,
    '2. 向用户清晰汇报发现的问题、所做修复与验证，以及合并的目标主分支和推送远端的最新 commit SHA。',
  );
  return {
    title: 'DSH Code Review 已完成',
    content: lines.join('\n'),
  };
}

function tokensEqual(expectedHex, actual) {
  if (typeof actual !== 'string' || actual.length === 0) return false;
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('JSON body must be an object'), { statusCode: 400 });
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    throw Object.assign(new Error(`Invalid JSON body: ${err.message}`), { statusCode: 400 });
  }
}

function writeEndpointAtomic(endpointFile, data) {
  mkdirSync(dirname(endpointFile), { recursive: true });
  const tmpFile = `${endpointFile}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpFile, endpointFile);
}

function removeOwnEndpoint(endpointFile, pid, token) {
  try {
    const parsed = JSON.parse(readFileSync(endpointFile, 'utf8'));
    if (parsed && parsed.pid === pid && parsed.token === token) {
      rmSync(endpointFile, { force: true });
    }
  } catch {
    /* ignore missing endpoint file during cleanup */
  }
}

function execFileAsync(command, args, options) {
  return new Promise((resolveExec, rejectExec) => {
    execFile(command, args, options, (err, stdout, stderr) => {
      if (err) {
        rejectExec(Object.assign(err, { stdout, stderr }));
        return;
      }
      resolveExec({ stdout, stderr });
    });
  });
}

export async function createNotifierServer(options = {}) {
  const token = options.token || randomBytes(32).toString('hex');
  const endpointFile = options.endpointPath || defaultSidecarEndpointPath();
  const env = options.env || process.env;
  const startedAt = new Date().toISOString();
  const seenEvents = new Set();

  const defaultSendMessage = async ({ conversationId, title, content }) => {
    const inv = resolveAgentApiInvocation(env);
    const args = [...inv.prefixArgs, 'send-message', '--title', title, conversationId, content];
    return await execFileAsync(inv.command, args, {
      env,
      shell: inv.shell,
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
  };
  const sendMessageFn = options.sendMessageFn || defaultSendMessage;

  const server = http.createServer(async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const prefix = 'Bearer ';
      const supplied = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length) : '';
      if (!tokensEqual(token, supplied)) {
        return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid or missing bearer token' });
      }

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        const inv = resolveAgentApiInvocation(env);
        return sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: VERSION,
          hasLsAddress: Boolean(env.ANTIGRAVITY_LS_ADDRESS),
          hasCsrfToken: Boolean(env.ANTIGRAVITY_CSRF_TOKEN),
          agentApiConfigured: Boolean(inv.command),
          startedAt,
        });
      }

      if (req.method === 'POST' && reqUrl.pathname === '/dsh-event') {
        const body = await readJsonBody(req);
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const event = typeof body.event === 'string' ? body.event.trim() : typeof body.status === 'string' ? body.status.trim() : '';
        if (!conversationId || !sessionId || !event) {
          return sendJson(res, 400, {
            ok: false,
            code: 'BAD_REQUEST',
            error: 'conversationId, sessionId, and event are required',
          });
        }

        const eventId = typeof body.eventId === 'string' && body.eventId.trim() ? body.eventId.trim() : randomUUID();
        if (seenEvents.has(eventId)) {
          return sendJson(res, 200, { ok: true, delivered: true, duplicate: true, eventId, conversationId });
        }

        const formatted = formatPushMessage({ ...body, event, sessionId });
        await sendMessageFn({
          conversationId,
          title: formatted.title,
          content: formatted.content,
          payload: body,
        });

        seenEvents.add(eventId);
        if (seenEvents.size > MAX_SEEN_EVENT_IDS) {
          const oldest = seenEvents.values().next().value;
          seenEvents.delete(oldest);
        }

        return sendJson(res, 200, {
          ok: true,
          delivered: true,
          eventId,
          conversationId,
          sessionId,
          event,
        });
      }

      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Unknown route ${req.method} ${reqUrl.pathname}` });
    } catch (error) {
      if (!res.headersSent) {
        const statusCode = Number(error?.statusCode) || 500;
        sendJson(res, statusCode, {
          ok: false,
          code: error?.code || 'INTERNAL_ERROR',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });

  const listenPort = Number(options.port ?? 0);
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : listenPort;
  const endpoint = {
    url: `http://127.0.0.1:${actualPort}`,
    host: '127.0.0.1',
    port: actualPort,
    token,
    pid: process.pid,
    startedAt,
    version: VERSION,
  };
  writeEndpointAtomic(endpointFile, endpoint);

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    removeOwnEndpoint(endpointFile, process.pid, token);
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }

  return { server, endpoint, endpointFile, close };
}

function normalizeFilePath(targetPath) {
  const abs = resolve(targetPath);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    real = abs;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  normalizeFilePath(fileURLToPath(import.meta.url)) === normalizeFilePath(process.argv[1]);

if (isEntrypoint) {
  createNotifierServer()
    .then((srv) => {
      console.log(
        `[dsh-code-review/notifier] listening on ${srv.endpoint.url} (hasLsAddress=${Boolean(process.env.ANTIGRAVITY_LS_ADDRESS)})`,
      );
      const shutdown = () => {
        void srv.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('[dsh-code-review/notifier] failed to start:', err);
      process.exit(1);
    });
}

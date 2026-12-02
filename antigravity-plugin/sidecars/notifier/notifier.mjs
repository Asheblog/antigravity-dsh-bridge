import http from 'node:http';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '0.5.4';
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

  const isActiveJobsPause = event === 'completed' && Array.isArray(payload.activeJobs) && payload.activeJobs.length > 0;
  if (isActiveJobsPause) {
    const lines = [
      `DeepSeek Harness Desktop 进入阶段静默（idle），但检测到仍有未结束的后台任务（activeJobs），本次代码评审可能尚未真正结束。`,
      `- sessionId: \`${sessionId}\``,
      ...(repoPath ? [`- repoPath: \`${repoPath}\``] : []),
      `- cursor: ${cursor}`,
      `- activeJobs: ${JSON.stringify(payload.activeJobs)}`,
      ...(Array.isArray(payload.warnings) && payload.warnings.length > 0 ? [`- warnings: ${payload.warnings.join('; ')}`] : []),
      '',
      '### 最近输出摘要',
      payload.finalText ? truncateText(payload.finalText, MAX_FINAL_TEXT_CHARS) : '(暂无文本输出，可调用 dsh_review_messages 查看详细历史)',
      '',
      '### 严禁并发操作，请先核实 DSH 状态',
      `1. **严禁立即在同一仓库（\`${repoPath || '.'}\`）并发运行 build、测试、文件修改或 \`git push\`**，以免与 DSH 后台任务发生冲突；`,
      `2. 请先调用 \`dsh_review_messages(sessionId="${sessionId}")\` 核实 DSH 是否真正完成（若 DSH 仍处于 \`running\`、\`activeGoal.drivable\` 或 \`activeJobs\` 未清空，\`dsh_review_messages\` 会自动重新挂载推送回调）；`,
      `3. 仅在确认 \`running === false\`、无活跃 Goal 且 \`activeJobs\` 已清空（或已显式调用 \`dsh_review_cancel\` 中止）后，再核查 \`git status\` 与 \`git log\` 并向用户汇报。`,
    ];
    return {
      title: 'DSH Code Review 阶段静默（存在未结束后台任务）',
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

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSecretRegex(secrets) {
  const unique = [...new Set(secrets.filter((s) => typeof s === 'string' && s.trim().length > 0))]
    .sort((a, b) => b.length - a.length);
  if (unique.length === 0) return null;
  return new RegExp(unique.map(escapeRegExp).join('|'), 'g');
}

function sanitizeValue(value, maxChars = 400, secretRegex = null) {
  let raw;
  if (value === null || value === undefined) {
    raw = '';
  } else if (Buffer.isBuffer(value)) {
    raw = value.toString('utf8');
  } else if (value instanceof Error) {
    raw = value.message || String(value);
  } else if (typeof value === 'string') {
    raw = value;
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    raw = String(value);
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }

  let clean = raw.replace(/[\r\n]+/g, ' ').trim();
  if (secretRegex) {
    clean = clean.replace(secretRegex, '[REDACTED]');
  }
  clean = clean.replace(/\bBearer\s+(?!\[REDACTED\](?=$|[\s"',;)]))(?:[^\s"']|\[REDACTED\])+/gi, 'Bearer [REDACTED]');

  if (Number.isFinite(maxChars) && maxChars > 0 && clean.length > maxChars) {
    const suffix = '...[truncated]';
    if (maxChars <= suffix.length) {
      return clean.slice(0, maxChars);
    }
    return `${clean.slice(0, maxChars - suffix.length)}${suffix}`;
  }
  return clean;
}

function extractSendErrorDetails(err, sanitizeLogValue, formattedContent = '') {
  const stderr = sanitizeLogValue(err?.stderr, 400);
  const stdout = sanitizeLogValue(err?.stdout, 400);
  const exitCode =
    typeof err?.exitCode === 'number' && Number.isFinite(err.exitCode)
      ? err.exitCode
      : typeof err?.code === 'number' && Number.isFinite(err.code)
        ? err.code
        : null;
  const rawCode = err?.code;
  const responseCode =
    typeof rawCode === 'string' && rawCode.trim()
      ? sanitizeLogValue(rawCode.trim(), 64)
      : 'SEND_MESSAGE_FAILED';
  const logCode =
    rawCode !== undefined && rawCode !== null && rawCode !== ''
      ? sanitizeLogValue(String(rawCode), 64)
      : exitCode !== null
        ? String(exitCode)
        : 'none';
  const signal = typeof err?.signal === 'string' && err.signal.trim() ? sanitizeLogValue(err.signal.trim(), 40) : null;
  const killed = Boolean(err?.killed);

  const buildExecSummary = () => {
    const parts = [];
    if (killed) parts.push('killed');
    if (exitCode !== null) parts.push(`exitCode=${exitCode}`);
    else if (typeof rawCode === 'string' && rawCode.trim()) parts.push(`code=${rawCode.trim()}`);
    if (signal) parts.push(`signal=${signal}`);
    return `agentapi send-message failed${parts.length ? ` (${parts.join(', ')})` : ''}`;
  };

  let reasonRaw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const cmd = typeof err?.cmd === 'string' ? err.cmd : '';
  if (cmd && reasonRaw.startsWith(`Command failed: ${cmd}`)) {
    const trailing = reasonRaw.slice(`Command failed: ${cmd}`.length).trim();
    const trailingClean = sanitizeLogValue(trailing, 400);
    const summary = buildExecSummary();
    reasonRaw = trailingClean && trailingClean !== stderr ? `${summary}: ${trailingClean}` : summary;
  } else if (/^Command failed:\s+.*\bsend-message\b[^\r\n]*/i.test(reasonRaw)) {
    const trailing = reasonRaw.replace(/^Command failed:\s+.*\bsend-message\b[^\r\n]*/i, '').trim();
    const trailingClean = sanitizeLogValue(trailing, 400);
    const summary = buildExecSummary();
    reasonRaw = trailingClean && trailingClean !== stderr ? `${summary}: ${trailingClean}` : summary;
  } else if (formattedContent && formattedContent.length > 40 && reasonRaw.includes(formattedContent)) {
    reasonRaw = reasonRaw.replaceAll(formattedContent, '[content]');
  }

  let reason = sanitizeLogValue(reasonRaw, 240);
  if (!reason) {
    reason = buildExecSummary();
  }

  let combinedError = reason;
  if (stderr) {
    if (!reason) {
      combinedError = stderr;
    } else if (reason === stderr || reason.endsWith(stderr)) {
      combinedError = reason;
    } else {
      combinedError = sanitizeLogValue(`${reason}: ${stderr}`, 400);
    }
  }

  return {
    stderr,
    stdout,
    exitCode,
    responseCode,
    logCode,
    signal,
    killed,
    reason,
    error: combinedError,
  };
}

export async function createNotifierServer(options = {}) {
  const token = options.token || randomBytes(32).toString('hex');
  const endpointFile = options.endpointPath || defaultSidecarEndpointPath();
  const env = options.env || process.env;
  const startedAt = new Date().toISOString();
  const seenEvents = new Set();
  const activeSends = new Map();
  const sendTimeoutMs =
    typeof options.sendTimeoutMs === 'number' && Number.isFinite(options.sendTimeoutMs) && options.sendTimeoutMs > 0
      ? options.sendTimeoutMs
      : 15000;

  const secretRegex = buildSecretRegex([
    token,
    typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN : '',
  ]);
  const sanitizeLogValue = (value, maxChars = 400) => sanitizeValue(value, maxChars, secretRegex);

  const defaultLogger = {
    info: (line) => console.log(line),
    warn: (line) => console.warn(line),
    error: (line) => console.error(line),
  };
  const logger = options.logger || defaultLogger;
  const log = (level, msg) => {
    const safeMsg = sanitizeLogValue(msg, Infinity);
    const line = `[${new Date().toISOString()}] [dsh-code-review/notifier] [${level}] ${safeMsg}`;
    try {
      const fn = logger?.[level] ?? (!options.logger ? defaultLogger[level] : logger?.info);
      if (typeof fn === 'function') {
        fn.call(logger, line);
      }
    } catch {
      /* ignore logger errors */
    }
  };

  const defaultSendMessage = async ({ conversationId, title, content }) => {
    const inv = resolveAgentApiInvocation(env);
    const args = [...inv.prefixArgs, 'send-message', '--title', title, conversationId, content];
    return await execFileAsync(inv.command, args, {
      env,
      shell: inv.shell,
      timeout: sendTimeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
  };
  const sendMessageFn = options.sendMessageFn || defaultSendMessage;

  async function sendEvent({ eventId, event, sessionId, conversationId, formatted, body }) {
    const startedSendAt = Date.now();
    try {
      await sendMessageFn({
        conversationId,
        title: formatted.title,
        content: formatted.content,
        payload: body,
      });
    } catch (sendErr) {
      const durationMs = Date.now() - startedSendAt;
      const details = extractSendErrorDetails(sendErr, sanitizeLogValue, formatted.content);
      log(
        'error',
        `sendMessage failed eventId=${sanitizeLogValue(eventId, 120)} event=${sanitizeLogValue(event, 64)} sessionId=${sanitizeLogValue(sessionId, 120)} conversationId=${sanitizeLogValue(conversationId, 120)} durationMs=${durationMs} code=${details.logCode} signal=${details.signal || 'none'} killed=${details.killed} error=${JSON.stringify(details.reason)} stderr=${JSON.stringify(details.stderr)} stdout=${JSON.stringify(details.stdout)}`,
      );
      return {
        ok: false,
        code: details.responseCode,
        error: details.error,
        ...(details.stderr ? { stderr: details.stderr } : {}),
        ...(details.exitCode !== null ? { exitCode: details.exitCode } : {}),
        ...(details.signal ? { signal: details.signal } : {}),
      };
    }

    const durationMs = Date.now() - startedSendAt;
    log(
      'info',
      `sendMessage succeeded eventId=${sanitizeLogValue(eventId, 120)} event=${sanitizeLogValue(event, 64)} sessionId=${sanitizeLogValue(sessionId, 120)} conversationId=${sanitizeLogValue(conversationId, 120)} durationMs=${durationMs}`,
    );

    seenEvents.add(eventId);
    if (seenEvents.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEvents.values().next().value;
      seenEvents.delete(oldest);
    }

    return {
      ok: true,
      delivered: true,
      eventId,
      conversationId,
      sessionId,
      event,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      let reqUrl;
      let reqPath = '/';
      try {
        reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        reqPath = reqUrl.pathname;
      } catch {
        reqPath = String(req.url || '/').split('?')[0];
        reqUrl = new URL('/', 'http://127.0.0.1');
      }

      const authHeader = req.headers.authorization || '';
      const prefix = 'Bearer ';
      const supplied = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length) : '';
      if (!tokensEqual(token, supplied)) {
        log(
          'warn',
          `unauthorized method=${sanitizeLogValue(req.method || 'UNKNOWN', 16)} path=${sanitizeLogValue(reqPath, 200)}`,
        );
        return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid or missing bearer token' });
      }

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
        let body;
        try {
          body = await readJsonBody(req);
        } catch (bodyErr) {
          if (Number(bodyErr?.statusCode) === 400) {
            const reason = sanitizeLogValue(bodyErr.message || 'Invalid JSON body', 400);
            log('warn', `invalid /dsh-event reason=${JSON.stringify(reason)}`);
            return sendJson(res, 400, {
              ok: false,
              code: 'BAD_REQUEST',
              error: reason,
            });
          }
          throw bodyErr;
        }

        const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const event = typeof body.event === 'string' ? body.event.trim() : typeof body.status === 'string' ? body.status.trim() : '';
        if (!conversationId || !sessionId || !event) {
          const reason = 'conversationId, sessionId, and event are required';
          log(
            'warn',
            `invalid /dsh-event reason=${JSON.stringify(reason)} conversationId=${sanitizeLogValue(conversationId || '-', 120)} sessionId=${sanitizeLogValue(sessionId || '-', 120)} event=${sanitizeLogValue(event || '-', 64)}`,
          );
          return sendJson(res, 400, {
            ok: false,
            code: 'BAD_REQUEST',
            error: reason,
          });
        }

        const eventId = typeof body.eventId === 'string' && body.eventId.trim() ? body.eventId.trim() : randomUUID();
        if (seenEvents.has(eventId)) {
          log(
            'info',
            `duplicate /dsh-event skipped eventId=${sanitizeLogValue(eventId, 120)} event=${sanitizeLogValue(event, 64)} sessionId=${sanitizeLogValue(sessionId, 120)} conversationId=${sanitizeLogValue(conversationId, 120)}`,
          );
          return sendJson(res, 200, { ok: true, delivered: true, duplicate: true, eventId, conversationId });
        }

        const formatted = formatPushMessage({ ...body, event, sessionId });
        log(
          'info',
          `incoming /dsh-event eventId=${sanitizeLogValue(eventId, 120)} event=${sanitizeLogValue(event, 64)} sessionId=${sanitizeLogValue(sessionId, 120)} conversationId=${sanitizeLogValue(conversationId, 120)} contentLen=${formatted.content.length}`,
        );

        let send = activeSends.get(eventId);
        const duplicate = Boolean(send);
        if (!send) {
          send = sendEvent({ eventId, event, sessionId, conversationId, formatted, body })
            .finally(() => activeSends.delete(eventId));
          activeSends.set(eventId, send);
        }
        const response = await send;
        return response.ok
          ? sendJson(res, 200, { ...response, ...(duplicate && { duplicate: true }) })
          : sendJson(res, 500, response);
      }

      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Unknown route ${req.method} ${reqUrl.pathname}` });
    } catch (error) {
      const statusCode = Number(error?.statusCode) || 500;
      const errCode =
        typeof error?.code === 'string' && error.code.trim()
          ? sanitizeLogValue(error.code.trim(), 64)
          : 'INTERNAL_ERROR';
      const conciseError = sanitizeLogValue(error instanceof Error ? error.message : String(error), 400);
      log(
        'error',
        `request handler error statusCode=${statusCode} code=${errCode} error=${JSON.stringify(conciseError)}`,
      );
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          ok: false,
          code: errCode,
          error: conciseError,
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
        `[${new Date().toISOString()}] [dsh-code-review/notifier] listening on ${srv.endpoint.url} version=${VERSION} hasLsAddress=${Boolean(process.env.ANTIGRAVITY_LS_ADDRESS)} hasCsrfToken=${Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN)}`,
      );
      const shutdown = () => {
        void srv.close().finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(`[${new Date().toISOString()}] [dsh-code-review/notifier] failed to start:`, err);
      process.exit(1);
    });
}

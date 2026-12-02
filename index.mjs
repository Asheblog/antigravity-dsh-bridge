import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const name = 'antigravity-dsh-bridge';
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'sessions', 'llm'];

const VERSION = '0.5.4';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const QUESTION_CARD_TOOLS = new Set(['ask_user', 'ask_user_question', 'question']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOCAL_INTERACTION_ID = /^[qa]-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Keep live waiters with the host service, not with one hot-reloaded HTTP server.
const pendingInteractionsByHost = (globalThis[Symbol.for('antigravity-dsh-bridge.pending-interactions')] ??= new WeakMap());

function validateLoopbackCallback(cb) {
  if (cb === undefined || cb === null) return null;
  if (typeof cb !== 'object' || Array.isArray(cb)) {
    throw Object.assign(new Error('callback must be an object'), { statusCode: 400, code: 'INVALID_CALLBACK' });
  }
  const url = typeof cb.url === 'string' ? cb.url.trim() : '';
  const token = typeof cb.token === 'string' ? cb.token.trim() : '';
  const conversationId = typeof cb.conversationId === 'string' ? cb.conversationId.trim() : '';
  const repoPath = typeof cb.repoPath === 'string' && cb.repoPath.trim() ? cb.repoPath.trim() : null;
  const sidecarEndpointPath =
    typeof cb.sidecarEndpointPath === 'string' && cb.sidecarEndpointPath.trim() ? cb.sidecarEndpointPath.trim() : null;
  if (!url || !token || !conversationId) {
    throw Object.assign(new Error('callback requires non-empty url, token, and conversationId'), {
      statusCode: 400,
      code: 'INVALID_CALLBACK',
    });
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw Object.assign(new Error(`Invalid callback URL: ${url}`), { statusCode: 400, code: 'INVALID_CALLBACK' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw Object.assign(new Error('callback URL must use http/https targeting a loopback host'), {
      statusCode: 400,
      code: 'INVALID_CALLBACK',
    });
  }
  return {
    url: parsed.toString(),
    token,
    conversationId,
    ...(repoPath ? { repoPath } : {}),
    ...(sidecarEndpointPath ? { sidecarEndpointPath } : {}),
  };
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}

export function defaultEndpointPath() {
  return join(dshHome(), 'state', 'antigravity-bridge', 'endpoint.json');
}

function canonicalPath(targetPath) {
  const abs = resolve(targetPath);
  let resolved = abs;
  try {
    resolved = realpathSync(abs);
  } catch {
    resolved = abs;
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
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
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('JSON body must be an object');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (cause) {
    if (cause.statusCode) throw cause;
    const err = new Error(`Invalid JSON body: ${cause.message}`);
    err.statusCode = 400;
    throw err;
  }
}

function extractBlocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('');
}

function parseJsonSafe(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function inspectActiveGoal(ctx, agent) {
  if (!agent) return null;
  const goal = ctx.get?.('goals')?.get?.(agent);
  if (!goal) return null;
  return {
    id: goal.id ?? null,
    phase: goal.phase ?? null,
    activation: goal.activation ?? null,
    roundsStarted: goal.roundsStarted ?? null,
    maxGoalRounds: goal.maxGoalRounds ?? null,
    drivable: goal.phase === 'active' && goal.activation === 'armed',
  };
}

function hasTerminalReviewStatus(text) {
  return (
    typeof text === 'string' &&
    /(?:^|[\n\r*`#\s])(?:status|状态)[`*]*\s*[:：][`*\s]*(?:clean|fixed_and_pushed|blocked)\b/i.test(text)
  );
}

function extractMessagesFromSession(agent, afterSeq = -1, maxMessages = 50) {
  const session = agent?.session;
  if (!session || typeof session.eventAt !== 'function') {
    return { messages: [], finalText: '', turnEndReason: null, unansweredQuestionCards: [], awaitedJobIds: [] };
  }
  const startSeq = Math.max(0, Number.isSafeInteger(afterSeq) ? afterSeq + 1 : 0);
  const totalSeq = Number(session.seq ?? 0);
  const collected = [];
  let finalText = '';
  let turnEndReason = null;
  let unansweredQuestionCards = [];
  let awaitedJobIds = [];

  // Scan awaitedJobIds from seq 0 (resetting on user/message) so mid-turn /review/watch or /review/respond never misses an active goal_wait_for_job.
  for (let seq = 0; seq < totalSeq; seq += 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === 'user/message') {
      awaitedJobIds = [];
      if (seq >= startSeq) {
        unansweredQuestionCards = [];
        finalText = '';
        turnEndReason = null;
        const text = extractBlocksText(event.data?.message?.content);
        if (text) {
          collected.push({ seq, role: 'user', text, time: event.time ?? null });
        }
      }
      continue;
    }
    if (event.type === 'tool/call') {
      const toolName = event.data?.name || event.data?.toolName || event.data?.call?.name;
      if (toolName === 'goal_wait_for_job') {
        const parsed = parseJsonSafe(event.data?.arguments ?? event.data?.args ?? event.data?.call?.arguments);
        const rawJobId = parsed?.job_id || parsed?.jobId;
        const jobId = typeof rawJobId === 'string' ? rawJobId.trim() : rawJobId != null ? String(rawJobId).trim() : '';
        if (jobId && !awaitedJobIds.includes(jobId)) {
          awaitedJobIds.push(jobId);
        }
      } else if (seq >= startSeq && QUESTION_CARD_TOOLS.has(toolName)) {
        const parsed = parseJsonSafe(event.data?.arguments ?? event.data?.args ?? event.data?.call?.arguments);
        if (parsed && (Array.isArray(parsed.questions) || typeof parsed.question === 'string' || typeof parsed.prompt === 'string')) {
          const callId = String(event.data?.callId || event.data?.id || seq);
          const questions = Array.isArray(parsed.questions)
            ? parsed.questions
            : [{ id: 'q1', prompt: parsed.question || parsed.prompt }];
          unansweredQuestionCards.push({
            callId,
            toolName,
            seq,
            title: parsed.title ?? null,
            subtitle: parsed.subtitle ?? null,
            questions,
          });
        }
      }
      continue;
    }
    if (seq < startSeq) continue;
    if (event.type === 'assistant/message') {
      const text = extractBlocksText(event.data?.message?.content);
      if (text) {
        finalText = text;
        collected.push({ seq, role: 'assistant', text, time: event.time ?? null });
      }
    } else if (event.type === 'turn/end') {
      turnEndReason = event.data?.reason ?? null;
    }
  }

  const bounded = maxMessages > 0 && collected.length > maxMessages ? collected.slice(-maxMessages) : collected;
  return { messages: bounded, finalText, turnEndReason, unansweredQuestionCards, awaitedJobIds };
}

function extractMessagesFromWaitOutput(output, maxMessages = 50) {
  const rawList = Array.isArray(output?.messages)
    ? output.messages
    : Array.isArray(output)
      ? output
      : [];
  const messages = [];
  let finalText = '';
  for (const item of rawList) {
    if (!item) continue;
    const role = item.role || 'assistant';
    const text = typeof item.text === 'string' ? item.text : extractBlocksText(item.content);
    if (!text) continue;
    if (role === 'assistant') finalText = text;
    messages.push({ seq: item.seq ?? null, role, text });
  }
  const bounded = maxMessages > 0 && messages.length > maxMessages ? messages.slice(-maxMessages) : messages;
  return { messages: bounded, finalText, turnEndReason: output?.reason ?? null };
}

function getRawActiveJobs(ctx, sessionId) {
  const jobs = ctx.get?.('jobs');
  if (!jobs || typeof jobs.list !== 'function') return [];
  const items = jobs.list(sessionId) ?? [];
  return items.filter((job) => job && (job.status === 'running' || job.status === 'stopping'));
}

function listActiveJobs(ctx, sessionId) {
  return getRawActiveJobs(ctx, sessionId).map((job) => ({
    id: job.id,
    status: job.status,
    command: job.command ?? job.label ?? null,
  }));
}

function computeJobsActivitySignature(ctx, sessionId) {
  return getRawActiveJobs(ctx, sessionId)
    .map((job) =>
      [
        job.id ?? '',
        job.status ?? '',
        job.updatedAt ?? '',
        job.outputLength ?? '',
        job.bytes ?? '',
      ].join(':'),
    )
    .sort()
    .join('|');
}

function delay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal?.aborted) {
      rejectDelay(signal.reason || new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveDelay();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(signal.reason || new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function writeEndpointAtomic(endpointFile, data) {
  mkdirSync(dirname(endpointFile), { recursive: true });
  const tmpFile = `${endpointFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpFile, endpointFile);
}

function removeOwnEndpoint(endpointFile, pid, token) {
  try {
    const raw = readFileSync(endpointFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.pid === pid && parsed.token === token) {
      rmSync(endpointFile, { force: true });
    }
  } catch {
    /* ignore missing or unreadable endpoint file on cleanup */
  }
}

/**
 * Create and start the authenticated loopback HTTP bridge backed by DSH Cordis services.
 * @param {object} ctx - DSH Cordis context (or mock context in unit tests).
 * @param {object} [options] - Optional server, watcher, logging, and push delivery overrides.
 */
export async function createBridgeServer(ctx, options = {}) {
  const token = options.token || randomBytes(32).toString('hex');
  const endpointFile = options.endpointPath || defaultEndpointPath();
  const watchersFile = options.watchersPath || join(dirname(endpointFile), 'watchers.json');
  const logFile = options.logPath || join(dirname(endpointFile), 'bridge.log');
  const maxLogBytes = options.maxLogBytes ?? 512 * 1024;
  const watcherTtlMs = options.watcherTtlMs ?? 24 * 60 * 60 * 1000;
  const settleMs = options.settleMs ?? 300;
  const pollSliceMs = options.pollSliceMs ?? 1000;
  const activeJobsGraceMs = options.activeJobsGraceMs ?? 60000;
  const activeJobsUnfinishedGraceMs = options.activeJobsUnfinishedGraceMs ?? 600000;
  const callbackTimeoutMs = options.callbackTimeoutMs ?? 20000;
  const callbackRetryDelaysMs =
    Array.isArray(options.callbackRetryDelaysMs) && options.callbackRetryDelaysMs.length > 0
      ? options.callbackRetryDelaysMs
      : [0, 500, 1500, 3000];
  const pendingDeliveryBackoffMs =
    Array.isArray(options.pendingDeliveryBackoffMs) && options.pendingDeliveryBackoffMs.length > 0
      ? options.pendingDeliveryBackoffMs
      : [5000, 10000, 20000, 30000, 60000];
  const pendingDeliveryMaxAgeMs = options.pendingDeliveryMaxAgeMs ?? 15 * 60 * 1000;
  const activeWaits = new Set();
  const managedSessions = new Set();
  const host = ctx.sessionController ?? ctx;
  const hostInteractions = pendingInteractionsByHost.get(host) ?? new Map();
  pendingInteractionsByHost.set(host, hostInteractions);
  const interactionScope = resolve(endpointFile);
  const pendingInteractions = hostInteractions.get(interactionScope) ?? new Map();
  hostInteractions.set(interactionScope, pendingInteractions);
  const interactionWaiters = new Map();
  const sessionCallbacks = new Map();
  const activeWatchers = new Map();
  const pendingDeliveryRetries = new Map();
  const knownCallbackTokens = new Set();
  const waterfallDisposers = [];
  let disposed = false;

  function rememberCallbackToken(cb) {
    const cbToken = typeof cb?.token === 'string' ? cb.token.trim() : '';
    if (!cbToken) return;
    if (knownCallbackTokens.size > 500) {
      const oldest = knownCallbackTokens.values().next().value;
      knownCallbackTokens.delete(oldest);
    }
    knownCallbackTokens.add(cbToken);
  }

  function sanitizeLogMessage(message, extraTokens = []) {
    const text = String(message ?? '').replace(/[\r\n]+/g, ' ').trim();
    const secrets = new Set();
    if (typeof token === 'string' && token.length > 0) secrets.add(token);
    for (const t of knownCallbackTokens) secrets.add(t);
    for (const t of extraTokens) {
      if (typeof t === 'string' && t.trim()) secrets.add(t.trim());
    }
    const known = [...secrets].sort((a, b) => b.length - a.length).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp(['\\bBearer\\s+\\S+', ...known].join('|'), 'gi');
    return text.replace(pattern, (value) => /^Bearer\s/i.test(value) ? 'Bearer [REDACTED]' : '[REDACTED]');
  }

  function appendBridgeLog(level, message, extraTokens = []) {
    const normalizedLevel = level === 'error' || level === 'warn' ? level : 'info';
    const sanitized = sanitizeLogMessage(message, extraTokens);
    const line = `[${new Date().toISOString()}] [${normalizedLevel}] ${sanitized}\n`;
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      try {
        if (Number.isFinite(maxLogBytes) && maxLogBytes > 0 && statSync(logFile).size >= maxLogBytes) {
          const rotated = `${logFile}.1`;
          rmSync(rotated, { force: true });
          renameSync(logFile, rotated);
        }
      } catch {
        /* log file may not exist yet or rotation failed */
      }
      appendFileSync(logFile, line, 'utf8');
    } catch {
      /* best-effort disk log must never break bridge execution */
    }
    try {
      const logger = ctx.get?.('logger');
      if (logger) {
        const fn =
          typeof logger[normalizedLevel] === 'function'
            ? logger[normalizedLevel]
            : normalizedLevel === 'error' && typeof logger.warn === 'function'
              ? logger.warn
              : typeof logger.info === 'function'
                ? logger.info
                : typeof logger.warn === 'function'
                  ? logger.warn
                  : null;
        fn?.call(logger, `antigravity-dsh-bridge ${sanitized}`);
      }
    } catch {
      /* ignore logger errors */
    }
  }

  function isValidPendingPayload(payload) {
    return (
      Boolean(payload) &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      typeof payload.eventId === 'string' &&
      payload.eventId.trim().length > 0 &&
      typeof payload.event === 'string' &&
      payload.event.trim().length > 0 &&
      typeof payload.sessionId === 'string' &&
      payload.sessionId.trim().length > 0
    );
  }

  function loadPersistedWatchers() {
    const out = {};
    let pruned = false;
    try {
      const raw = readFileSync(watchersFile, 'utf8');
      if (!raw.trim()) return { map: out, pruned: false };
      const parsed = JSON.parse(raw);
      const rawSessions = parsed?.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
      const now = Date.now();
      for (const [sid, entry] of Object.entries(rawSessions)) {
        if (!sid || !entry || typeof entry !== 'object') {
          pruned = true;
          continue;
        }
        const updatedMs = Date.parse(entry.updatedAt);
        if (!Number.isFinite(updatedMs) || now - updatedMs > watcherTtlMs) {
          pruned = true;
          continue;
        }
        try {
          const cb = validateLoopbackCallback(entry.callback);
          if (!cb) {
            pruned = true;
            continue;
          }
          rememberCallbackToken(cb);
          const state =
            entry.state === 'awaiting_respond' || entry.state === 'pending_delivery' || entry.state === 'watching'
              ? entry.state
              : 'watching';
          if (state === 'pending_delivery' || entry.state === 'delivering') {
            if (!isValidPendingPayload(entry.pendingPayload)) {
              pruned = true;
              continue;
            }
            const firstFailedAt =
              typeof entry.firstFailedAt === 'string' && Number.isFinite(Date.parse(entry.firstFailedAt))
                ? entry.firstFailedAt
                : entry.updatedAt;
            const firstFailedMs = Date.parse(firstFailedAt);
            if (!Number.isFinite(firstFailedMs) || now - firstFailedMs > pendingDeliveryMaxAgeMs) {
              pruned = true;
              continue;
            }
            out[sid] = {
              sessionId: sid,
              afterSeq: Number.isSafeInteger(entry.afterSeq) ? entry.afterSeq : -1,
              callback: cb,
              state: 'pending_delivery',
              pendingPayload: entry.pendingPayload,
              firstFailedAt,
              retryCount: Number.isSafeInteger(entry.retryCount) && entry.retryCount >= 0 ? entry.retryCount : 0,
              lastError: typeof entry.lastError === 'string' ? sanitizeLogMessage(entry.lastError, [cb.token]) : null,
              updatedAt: entry.updatedAt,
            };
          } else {
            out[sid] = {
              sessionId: sid,
              afterSeq: Number.isSafeInteger(entry.afterSeq) ? entry.afterSeq : -1,
              callback: cb,
              state,
              updatedAt: entry.updatedAt,
            };
          }
        } catch {
          pruned = true;
        }
      }
    } catch {
      /* missing or unreadable watchers.json */
    }
    return { map: out, pruned };
  }

  function savePersistedWatchers(map) {
    try {
      writeEndpointAtomic(watchersFile, { sessions: map });
    } catch (err) {
      appendBridgeLog('warn', `Failed to save watchers.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const initialWatchers = loadPersistedWatchers();
  const persistedWatchers = initialWatchers.map;
  if (initialWatchers.pruned) {
    savePersistedWatchers(persistedWatchers);
  }

  function upsertPersistedWatcher(
    sessionId,
    { afterSeq, callback, state = 'watching', pendingPayload, firstFailedAt, retryCount, lastError },
  ) {
    if (disposed || !sessionId || !callback) return;
    rememberCallbackToken(callback);
    const entry = {
      sessionId,
      afterSeq: Number.isSafeInteger(afterSeq) ? afterSeq : -1,
      callback,
      state,
      updatedAt: new Date().toISOString(),
    };
    if (state === 'pending_delivery' || state === 'delivering') {
      if (pendingPayload !== undefined) entry.pendingPayload = pendingPayload;
      if (firstFailedAt !== undefined) entry.firstFailedAt = firstFailedAt;
      if (retryCount !== undefined) entry.retryCount = retryCount;
      if (lastError !== undefined) entry.lastError = lastError;
    }
    persistedWatchers[sessionId] = entry;
    savePersistedWatchers(persistedWatchers);
  }

  function removePersistedWatcher(sessionId) {
    if (disposed || !sessionId || !(sessionId in persistedWatchers)) return;
    delete persistedWatchers[sessionId];
    savePersistedWatchers(persistedWatchers);
  }

  function refreshCallbackFromSidecarFile(callback) {
    const scPath = callback?.sidecarEndpointPath;
    if (!scPath) return null;
    try {
      const raw = readFileSync(scPath, 'utf8');
      if (!raw.trim()) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.url !== 'string' || typeof parsed?.token !== 'string') return null;
      const baseUrl = parsed.url.trim().replace(/\/+$/, '');
      if (!baseUrl || !parsed.token.trim()) return null;
      const refreshed = validateLoopbackCallback({
        ...callback,
        url: `${baseUrl}/dsh-event`,
        token: parsed.token.trim(),
      });
      rememberCallbackToken(refreshed);
      return refreshed;
    } catch {
      return null;
    }
  }

  const FATAL_CALLBACK_STATUSES = new Set([400, 413, 422]);
  const ENDPOINT_MISMATCH_STATUSES = new Set([403, 404, 405]);

  function formatCallbackHttpError(status, bodyText, secrets) {
    const parsed = parseJsonSafe(bodyText);
    if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error.trim()) {
      const parts = [parsed.error.trim()];
      if (
        typeof parsed.stderr === 'string' &&
        parsed.stderr.trim() &&
        !parsed.error.includes(parsed.stderr.trim())
      ) {
        parts.push(`stderr=${parsed.stderr.trim()}`);
      }
      if (parsed.exitCode !== undefined && parsed.exitCode !== null) parts.push(`exitCode=${parsed.exitCode}`);
      if (parsed.signal) parts.push(`signal=${parsed.signal}`);
      return `HTTP ${status}: ${sanitizeLogMessage(parts.join(' | '), secrets).slice(0, 600)}`;
    }
    const trimmed = sanitizeLogMessage(bodyText, secrets).slice(0, 600);
    return `HTTP ${status}${trimmed ? `: ${trimmed}` : ''}`;
  }

  async function deliverCallback(callback, payload, { delays = callbackRetryDelaysMs, signal } = {}) {
    if (!callback?.url || !callback?.token) {
      return { ok: false, callback, error: 'Missing callback url or token', fatal: true, attempts: 0 };
    }
    rememberCallbackToken(callback);
    const retryDelays = Array.isArray(delays) && delays.length > 0 ? delays : [0];
    let currentCallback = callback;
    let lastErrMsg = 'Callback delivery failed';
    let fatal = false;
    let attempts = 0;

    for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
      if (disposed || signal?.aborted) {
        return {
          ok: false,
          callback: currentCallback,
          error: signal?.reason ? (signal.reason instanceof Error ? signal.reason.message : String(signal.reason)) : 'Aborted',
          fatal: false,
          attempts,
        };
      }
      const waitMs = retryDelays[attempt];
      if (waitMs > 0) {
        try {
          await delay(waitMs, signal);
        } catch (err) {
          return {
            ok: false,
            callback: currentCallback,
            error: err instanceof Error ? err.message : String(err),
            fatal: false,
            attempts,
          };
        }
      }
      if (disposed || signal?.aborted) {
        return {
          ok: false,
          callback: currentCallback,
          error: signal?.reason ? (signal.reason instanceof Error ? signal.reason.message : String(signal.reason)) : 'Aborted',
          fatal: false,
          attempts,
        };
      }

      attempts += 1;
      const reqAc = new AbortController();
      const timer = setTimeout(
        () => reqAc.abort(new Error(`Callback request timed out after ${callbackTimeoutMs}ms`)),
        callbackTimeoutMs,
      );
      timer.unref?.();
      const onCallerAbort = () => reqAc.abort(signal?.reason || new Error('Callback delivery aborted'));
      signal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        const res = await fetch(currentCallback.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${currentCallback.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          redirect: 'manual',
          signal: reqAc.signal,
        });
        if (res.ok) {
          void res.body?.cancel?.().catch(() => {});
          appendBridgeLog(
            'info',
            `Callback delivered sessionId=${payload?.sessionId ?? 'unknown'} event=${payload?.event ?? 'unknown'} eventId=${payload?.eventId ?? 'unknown'} attempt=${attempt + 1}/${retryDelays.length} url=${currentCallback.url}`,
            [callback?.token, currentCallback?.token],
          );
          return { ok: true, callback: currentCallback, attempts };
        }

        const bodyText = await res.text().catch(() => '');
        lastErrMsg = formatCallbackHttpError(res.status, bodyText, [callback.token, currentCallback.token]);
        appendBridgeLog(
          'warn',
          `Callback attempt failed sessionId=${payload?.sessionId ?? 'unknown'} event=${payload?.event ?? 'unknown'} eventId=${payload?.eventId ?? 'unknown'} attempt=${attempt + 1}/${retryDelays.length} url=${currentCallback.url} error=${lastErrMsg}`,
          [callback?.token, currentCallback?.token],
        );
        if (FATAL_CALLBACK_STATUSES.has(res.status)) {
          fatal = true;
          break;
        }
        const refreshed = refreshCallbackFromSidecarFile(currentCallback);
        if (refreshed && (refreshed.url !== currentCallback.url || refreshed.token !== currentCallback.token)) {
          currentCallback = refreshed;
        } else if (ENDPOINT_MISMATCH_STATUSES.has(res.status) || (res.status >= 300 && res.status < 400)) {
          fatal = true;
          break;
        }
      } catch (err) {
        lastErrMsg = sanitizeLogMessage(err instanceof Error ? err.message : String(err), [callback.token, currentCallback.token]);
        appendBridgeLog(
          'warn',
          `Callback attempt failed sessionId=${payload?.sessionId ?? 'unknown'} event=${payload?.event ?? 'unknown'} eventId=${payload?.eventId ?? 'unknown'} attempt=${attempt + 1}/${retryDelays.length} url=${currentCallback.url} error=${lastErrMsg}`,
          [callback?.token, currentCallback?.token],
        );
        if (disposed || signal?.aborted) {
          return { ok: false, callback: currentCallback, error: lastErrMsg, fatal: false, attempts };
        }
        const refreshed = refreshCallbackFromSidecarFile(currentCallback);
        if (refreshed && (refreshed.url !== currentCallback.url || refreshed.token !== currentCallback.token)) {
          currentCallback = refreshed;
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onCallerAbort);
      }
    }

    return { ok: false, callback: currentCallback, error: lastErrMsg, fatal, attempts };
  }

  function cancelPendingDelivery(sessionId, reason = 'cancelled') {
    if (!sessionId) return;
    const existing = pendingDeliveryRetries.get(sessionId);
    if (existing) {
      pendingDeliveryRetries.delete(sessionId);
      existing.ac.abort(new Error(reason));
      appendBridgeLog('info', `Cancelled pending_delivery sessionId=${sessionId} reason=${reason}`);
    }
  }

  function schedulePendingDelivery(sessionId, { immediate = false } = {}) {
    if (disposed || !sessionId) return;
    cancelPendingDelivery(sessionId, 'Rescheduled');
    const retryAc = new AbortController();
    let sleepWake = null;
    let nudgeNotBefore = 0;
    let shouldSleepBeforeAttempt = !immediate;

    const nudge = () => sleepWake?.();

    const entry = { ac: retryAc, nudge };
    pendingDeliveryRetries.set(sessionId, entry);

    async function sleepInterruptible(ms) {
      if (ms <= 0) return;
      if (retryAc.signal.aborted) {
        throw retryAc.signal.reason || new Error('Aborted');
      }
      const scheduledAt = Date.now() + ms;
      let timer = null;
      let onAbort = null;
      let wakeEarly = null;
      try {
        await new Promise((resolveSleep, rejectSleep) => {
          let settled = false;
          onAbort = () => {
            if (settled) return;
            settled = true;
            rejectSleep(retryAc.signal.reason || new Error('Aborted'));
          };
          wakeEarly = () => {
            if (settled) return;
            settled = true;
            sleepWake = null;
            resolveSleep();
          };
          sleepWake = () => {
            if (Date.now() < nudgeNotBefore) return;
            // One expedited attempt per backoff window, even when health is polled.
            nudgeNotBefore = scheduledAt;
            wakeEarly();
          };
          timer = setTimeout(wakeEarly, ms);
          timer.unref?.();
          retryAc.signal.addEventListener('abort', onAbort, { once: true });
        });
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (onAbort) retryAc.signal.removeEventListener('abort', onAbort);
        sleepWake = null;
      }
    }

    appendBridgeLog('info', `Scheduled pending_delivery sessionId=${sessionId} immediate=${immediate}`);

    void (async () => {
      try {
        while (!disposed && !retryAc.signal.aborted) {
          const record = persistedWatchers[sessionId];
          if (!record || record.state !== 'pending_delivery' || !record.pendingPayload) {
            break;
          }

          const firstFailedIso = record.firstFailedAt || record.updatedAt;
          const firstFailedMs = Date.parse(firstFailedIso);
          const elapsedMs = Number.isFinite(firstFailedMs) ? Date.now() - firstFailedMs : pendingDeliveryMaxAgeMs;
          const remainingTtlMs = pendingDeliveryMaxAgeMs - elapsedMs;
          if (remainingTtlMs <= 0) {
            appendBridgeLog(
              'warn',
              `Expired pending_delivery dropped sessionId=${sessionId} event=${record.pendingPayload.event} eventId=${record.pendingPayload.eventId} ageMs=${elapsedMs}`,
              [record.callback?.token],
            );
            removePersistedWatcher(sessionId);
            break;
          }

          if (shouldSleepBeforeAttempt) {
            const retryCount = Number.isSafeInteger(record.retryCount) ? record.retryCount : 1;
            const backoffIdx = Math.max(0, Math.min(pendingDeliveryBackoffMs.length - 1, retryCount - 1));
            await sleepInterruptible(Math.min(pendingDeliveryBackoffMs[backoffIdx], remainingTtlMs));
            shouldSleepBeforeAttempt = false;
            continue;
          }
          shouldSleepBeforeAttempt = true;

          const refreshed = refreshCallbackFromSidecarFile(record.callback);
          const attemptCb = refreshed || record.callback;
          rememberCallbackToken(attemptCb);

          const delivery = await deliverCallback(attemptCb, record.pendingPayload, {
            delays: [0],
            signal: retryAc.signal,
          });

          if (disposed || retryAc.signal.aborted) break;
          const latestRecord = persistedWatchers[sessionId];
          if (!latestRecord || latestRecord.state !== 'pending_delivery') break;

          if (delivery.ok) {
            sessionCallbacks.set(sessionId, delivery.callback);
            appendBridgeLog(
              'info',
              `Recovered pending_delivery sessionId=${sessionId} event=${latestRecord.pendingPayload.event} eventId=${latestRecord.pendingPayload.eventId} retryCount=${latestRecord.retryCount ?? 0} url=${delivery.callback.url}`,
              [latestRecord.callback?.token, delivery.callback?.token],
            );
            if (latestRecord.pendingPayload.event === 'input_required') {
              upsertPersistedWatcher(sessionId, {
                afterSeq: latestRecord.afterSeq,
                callback: delivery.callback,
                state: 'awaiting_respond',
              });
            } else {
              removePersistedWatcher(sessionId);
            }
            break;
          }

          if (delivery.fatal) {
            appendBridgeLog(
              'error',
              `Fatal pending_delivery failure; dropping sessionId=${sessionId} event=${latestRecord.pendingPayload.event} eventId=${latestRecord.pendingPayload.eventId} error=${delivery.error}`,
              [latestRecord.callback?.token, delivery.callback?.token],
            );
            removePersistedWatcher(sessionId);
            break;
          }

          const nextRetryCount = (Number.isSafeInteger(latestRecord.retryCount) ? latestRecord.retryCount : 0) + 1;
          sessionCallbacks.set(sessionId, delivery.callback);
          upsertPersistedWatcher(sessionId, {
            afterSeq: latestRecord.afterSeq,
            callback: delivery.callback,
            state: 'pending_delivery',
            pendingPayload: latestRecord.pendingPayload,
            firstFailedAt: firstFailedIso,
            retryCount: nextRetryCount,
            lastError: delivery.error,
          });
          const nextBackoffIdx = Math.max(0, Math.min(pendingDeliveryBackoffMs.length - 1, nextRetryCount - 1));
          const nextElapsedMs = Number.isFinite(firstFailedMs) ? Date.now() - firstFailedMs : pendingDeliveryMaxAgeMs;
          const nextRemainingTtlMs = Math.max(0, pendingDeliveryMaxAgeMs - nextElapsedMs);
          const nextSleepMs = Math.min(pendingDeliveryBackoffMs[nextBackoffIdx], nextRemainingTtlMs);
          appendBridgeLog(
            'warn',
            `pending_delivery retry failed; nextSleepMs=${nextSleepMs} sessionId=${sessionId} event=${latestRecord.pendingPayload.event} eventId=${latestRecord.pendingPayload.eventId} retryCount=${nextRetryCount} error=${delivery.error}`,
            [latestRecord.callback?.token, delivery.callback?.token],
          );
        }
      } catch (err) {
        if (!retryAc.signal.aborted && !disposed) {
          appendBridgeLog(
            'warn',
            `pending_delivery loop error sessionId=${sessionId} error=${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        if (pendingDeliveryRetries.get(sessionId) === entry) {
          pendingDeliveryRetries.delete(sessionId);
        }
      }
    })();
  }

  function nudgePendingDeliveries() {
    if (disposed) return;
    for (const entry of pendingDeliveryRetries.values()) {
      try {
        entry.nudge();
      } catch {
        /* ignore nudge errors */
      }
    }
  }

  async function waitForProgressingSubagents(agent, remainingMs, signal, sessionId) {
    const subagents = ctx.get?.('subagents');
    if (!subagents) return { kind: 'done', worked: false };

    let wokenByInteraction = false;
    let removeWake = () => {};
    const interactionWake = new Promise((resolveWake) => {
      removeWake = addInteractionWaiter(sessionId, () => {
        wokenByInteraction = true;
        resolveWake({ kind: 'interaction-arrived' });
      });
    });

    try {
      const manager = subagents.manager;
      if (manager?.resident && manager?.materializations) {
        const pending = [...manager.materializations].filter((item) => item && item.root === agent);
        const children = [...manager.resident.values()].filter((item) => item && item.root === agent);
        const progressing = children.filter(
          (item) =>
            item.kind === 'external' ||
            item.closing !== undefined ||
            item.handle?.agent?.status !== 'idle' ||
            (item.handle?.agent?.inbox?.nextTurn?.length ?? 0) > 0 ||
            (item.handle?.agent?.inbox?.nextStep?.length ?? 0) > 0,
        );
        // Idle local resident subagents with empty inbox stay parked without blocking host completion.
        if (pending.length === 0 && progressing.length === 0) {
          return { kind: 'done', worked: false };
        }
        const waits = [
          ...pending.map((item) => item.settled),
          ...progressing.map((item) =>
            item.kind === 'local' && typeof item.handle?.agent?.whenIdle === 'function'
              ? item.handle.agent.whenIdle()
              : item.result?.promise?.catch?.(() => undefined),
          ),
        ].filter(Boolean);
        return await Promise.race([
          Promise.all(waits).then(() => ({ kind: 'done', worked: true })),
          delay(remainingMs, signal).then(() => ({ kind: 'timeout' })),
          interactionWake,
        ]);
      }

      if (typeof subagents.waitForTreeWork === 'function') {
        return await Promise.race([
          subagents.waitForTreeWork(agent).then((worked) => ({ kind: 'done', worked })),
          delay(remainingMs, signal).then(() => ({ kind: 'timeout' })),
          interactionWake,
        ]);
      }

      return { kind: 'done', worked: false };
    } finally {
      removeWake();
      void wokenByInteraction;
    }
  }

  function notifyInteractionWaiters(sessionId) {
    const set = interactionWaiters.get(sessionId);
    if (!set) return;
    for (const wake of [...set]) {
      try {
        wake();
      } catch {
        /* ignore waiter callback errors */
      }
    }
  }

  function addInteractionWaiter(sessionId, wake) {
    let set = interactionWaiters.get(sessionId);
    if (!set) {
      set = new Set();
      interactionWaiters.set(sessionId, set);
    }
    set.add(wake);
    return () => {
      set.delete(wake);
      if (set.size === 0) interactionWaiters.delete(sessionId);
    };
  }

  function serializeQuestionPayload(request) {
    const questions = Array.isArray(request?.questions)
      ? request.questions.map((q) => ({
          id: q.id,
          ...(q.header !== undefined ? { header: q.header } : {}),
          question: q.question ?? q.prompt ?? '',
          ...(q.detail !== undefined ? { detail: q.detail } : {}),
          ...(Array.isArray(q.options) ? { options: q.options } : {}),
          ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
        }))
      : [];
    return { questions };
  }

  function getPendingInteractionForSession(sessionId) {
    for (const entry of pendingInteractions.values()) {
      if (entry.sessionId === sessionId) {
        return {
          interactionId: entry.interactionId,
          kind: entry.kind,
          createdAt: entry.createdAt,
          ...entry.payload,
        };
      }
    }
    const gw = ctx.get?.('typertGateway');
    if (gw?.pendingRemoteEvents && typeof gw.pendingRemoteEvents.values === 'function') {
      for (const pending of gw.pendingRemoteEvents.values()) {
        if (String(pending?.frame?.agentId) === sessionId) {
          const ev = pending.frame.event;
          return {
            interactionId: pending.id,
            kind: ev === 'approval/request' ? 'approval' : 'question',
            via: 'typertGateway',
            ...(pending.frame.request && typeof pending.frame.request === 'object' ? pending.frame.request : {}),
          };
        }
      }
    }
    return null;
  }

  if (typeof ctx.on === 'function') {
    waterfallDisposers.push(
      ctx.on('user-questions/request', (request, next) => {
        const sessionId = request?.agent?.id;
        if (!sessionId || !managedSessions.has(sessionId)) return next();

        const interactionId = `q-${randomUUID()}`;
        const payload = serializeQuestionPayload(request);
        return new Promise((resolvePrompt, rejectPrompt) => {
          const onAbort = () => {
            if (!pendingInteractions.has(interactionId)) return;
            pendingInteractions.delete(interactionId);
            rejectPrompt(request.signal?.reason || new Error('Question aborted'));
          };
          const cleanup = () => {
            request.signal?.removeEventListener?.('abort', onAbort);
          };
          if (request.signal?.aborted) {
            rejectPrompt(request.signal.reason || new Error('Question aborted'));
            return;
          }
          request.signal?.addEventListener?.('abort', onAbort, { once: true });

          pendingInteractions.set(interactionId, {
            interactionId,
            kind: 'question',
            sessionId,
            createdAt: new Date().toISOString(),
            payload,
            resolve: resolvePrompt,
            reject: rejectPrompt,
            cleanup,
          });
          notifyInteractionWaiters(sessionId);
        });
      }),
    );

    waterfallDisposers.push(
      ctx.on('approval/request', (request, next) => {
        const sessionId = request?.agent?.id;
        if (!sessionId || !managedSessions.has(sessionId)) return next();

        const interactionId = `a-${randomUUID()}`;
        const payload = {
          toolName: request.toolName ?? null,
          callId: request.callId ?? null,
          reason: request.reason ?? null,
        };
        return new Promise((resolveApproval) => {
          const onAbort = () => {
            if (!pendingInteractions.has(interactionId)) return;
            pendingInteractions.delete(interactionId);
            resolveApproval('cancelled');
          };
          const cleanup = () => {
            request.signal?.removeEventListener?.('abort', onAbort);
          };
          if (request.signal?.aborted) {
            resolveApproval('cancelled');
            return;
          }
          request.signal?.addEventListener?.('abort', onAbort, { once: true });

          pendingInteractions.set(interactionId, {
            interactionId,
            kind: 'approval',
            sessionId,
            createdAt: new Date().toISOString(),
            payload,
            resolve: resolveApproval,
            reject: () => resolveApproval('cancelled'),
            cleanup,
          });
          notifyInteractionWaiters(sessionId);
        });
      }),
    );
  }

  async function handleHealth(_req, res) {
    let pendingDeliveries = 0;
    for (const entry of Object.values(persistedWatchers)) {
      if (entry?.state === 'pending_delivery') pendingDeliveries += 1;
    }
    nudgePendingDeliveries();
    return sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      version: VERSION,
      hasSubagents: Boolean(ctx.get?.('subagents')),
      hasJobs: Boolean(ctx.get?.('jobs')),
      hasGoals: Boolean(ctx.get?.('goals')),
      hasAgentPresets: Boolean(ctx.get?.('agentPresets')),
      hasPermissionPresets: Boolean(ctx.get?.('permissionPresets')),
      supportsPushCallback: true,
      supportsWatchReattach: true,
      activeWatchers: activeWatchers.size,
      pendingDeliveries,
    });
  }

  async function handleCatalog(_req, res) {
    let models = { default: null, routableProviders: [], groups: [], failures: [] };
    if (typeof ctx.sessionController?.modelCatalog === 'function') {
      try {
        const raw = await ctx.sessionController.modelCatalog();
        if (raw && typeof raw === 'object') {
          models = {
            default: raw.default ?? null,
            routableProviders: Array.isArray(raw.routableProviders) ? raw.routableProviders : [],
            groups: Array.isArray(raw.groups) ? raw.groups : [],
            failures: Array.isArray(raw.failures) ? raw.failures : [],
          };
        }
      } catch (err) {
        models.failures = [{ id: 'catalog', name: 'modelCatalog', message: err instanceof Error ? err.message : String(err) }];
      }
    }

    let presets = [];
    let defaultPreset = null;
    const agentPresets = ctx.get?.('agentPresets');
    if (agentPresets) {
      defaultPreset = agentPresets.defaultId ?? null;
      if (typeof agentPresets.list === 'function') {
        try {
          const list = await agentPresets.list();
          if (Array.isArray(list)) {
            presets = list.map((p) => ({
              id: p.id,
              name: p.name ?? p.id,
              ...(p.description ? { description: p.description } : {}),
              isDefault: p.id === defaultPreset,
              ...(p.broken ? { broken: p.broken } : {}),
            }));
          }
        } catch {
          /* ignore preset list errors */
        }
      }
    }

    let permissionPresets = [
      { id: 'danger-full-access', name: 'danger-full-access' },
      { id: 'workspace-write', name: 'workspace-write' },
      { id: 'read-only', name: 'read-only' },
    ];
    const ppService = ctx.get?.('permissionPresets');
    if (ppService && typeof ppService.list === 'function') {
      try {
        const rawPp = await ppService.list();
        if (Array.isArray(rawPp) && rawPp.length > 0) {
          permissionPresets = rawPp.map((item) =>
            typeof item === 'string'
              ? { id: item, name: item }
              : { id: item.id ?? item.name, name: item.name ?? item.id },
          );
        }
      } catch {
        /* fallback to standard permission presets */
      }
    }

    return sendJson(res, 200, {
      ok: true,
      models,
      presets,
      defaultPreset,
      permissionPresets,
    });
  }

  async function handleSessions(reqUrl, res) {
    const cwdFilter = reqUrl.searchParams.get('cwd');
    const limit = Math.max(1, Math.min(200, Number(reqUrl.searchParams.get('limit') || 30)));
    const canonicalFilter = cwdFilter ? canonicalPath(cwdFilter) : null;
    const ac = new AbortController();
    let items = [];

    try {
      const listResult = await ctx.sessionController.list({}, ac.signal);
      items = Array.isArray(listResult?.items) ? listResult.items : [];
    } catch {
      const liveAgents = typeof ctx.agents?.list === 'function' ? ctx.agents.list() : [];
      items = liveAgents.map((agent) => ({
        sessionId: agent.id,
        cwd: agent.session?.header?.cwd ?? null,
        title: agent.session?.header?.title ?? null,
        updatedAt: agent.session?.header?.updatedAt ?? null,
      }));
    }

    const archivedIds = new Set(ctx.workspaceRegistry?.archivedSessionIds ?? []);
    const presets = ctx.get?.('agentPresets');
    const enriched = [];

    for (const item of items) {
      if (!item?.sessionId || archivedIds.has(item.sessionId)) continue;
      const live = ctx.agents?.get?.(item.sessionId);
      const itemCwd = item.cwd ?? live?.session?.header?.cwd ?? null;
      if (canonicalFilter && (!itemCwd || canonicalPath(itemCwd) !== canonicalFilter)) continue;
      enriched.push({
        sessionId: item.sessionId,
        cwd: itemCwd,
        title: item.title ?? live?.session?.header?.title ?? null,
        active: Boolean(live),
        running: live ? live.status === 'running' : false,
        seq: live?.session?.seq ?? item.seq ?? null,
        preset: live && presets?.presetForSession ? presets.presetForSession(live.session) ?? null : item.agentPreset ?? null,
        updatedAt: item.updatedAt ?? null,
      });
      if (enriched.length >= limit) break;
    }

    return sendJson(res, 200, { ok: true, items: enriched });
  }

  async function handleReviewStart(req, res) {
    const body = await readJsonBody(req);
    const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!cwd) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'cwd is required' });
    if (!prompt) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'prompt is required' });
    const callback = validateLoopbackCallback(body.callback);

    let stat;
    try {
      stat = statSync(cwd);
    } catch (err) {
      return sendJson(res, 400, { ok: false, code: 'INVALID_CWD', error: `cwd does not exist: ${cwd} (${err.message})` });
    }
    if (!stat.isDirectory()) {
      return sendJson(res, 400, { ok: false, code: 'INVALID_CWD', error: `cwd is not a directory: ${cwd}` });
    }

    const newSession = body.newSession === true;
    const requestedSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    const requestedPreset = typeof body.preset === 'string' && body.preset.trim() ? body.preset.trim() : undefined;
    const requestedProvider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : undefined;
    const requestedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    const requestedReasoning =
      typeof body.reasoningEffort === 'string' && body.reasoningEffort.trim() ? body.reasoningEffort.trim() : undefined;
    const permissionPreset =
      typeof body.permissionPreset === 'string' && body.permissionPreset.trim()
        ? body.permissionPreset.trim()
        : 'danger-full-access';
    const deliveryMode = body.deliveryMode === 'steer' ? 'steer' : 'queue';
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined;

    if ((requestedProvider && !requestedModel) || (!requestedProvider && requestedModel)) {
      return sendJson(res, 400, {
        ok: false,
        code: 'BAD_REQUEST',
        error: 'provider and model must be specified together when overriding the session model',
      });
    }

    const workspace = await ctx.workspaceRegistry.create(cwd);
    const canonicalWorkspace = canonicalPath(workspace.path || cwd);

    let agent;
    let reused = false;

    if (requestedSessionId && !newSession) {
      const archived = ctx.workspaceRegistry?.archivedSessionIds ?? [];
      if (archived.includes(requestedSessionId)) {
        return sendJson(res, 409, {
          ok: false,
          code: 'SESSION_ARCHIVED',
          error: `session "${requestedSessionId}" is archived`,
        });
      }
      const found = await ctx.sessionController.resolveAgent(requestedSessionId);
      if ('error' in found) {
        const code = found.error?.code || 'SESSION_RESOLVE_FAILED';
        const status = code === 'session/not-found' ? 404 : 409;
        return sendJson(res, status, {
          ok: false,
          code,
          error: found.error?.message || `Failed to resolve session ${requestedSessionId}`,
        });
      }
      const existingCwd = found.agent?.session?.header?.cwd;
      if (existingCwd && canonicalPath(existingCwd) !== canonicalWorkspace) {
        return sendJson(res, 409, {
          ok: false,
          code: 'SESSION_CWD_MISMATCH',
          error: `session "${requestedSessionId}" belongs to "${existingCwd}", not "${workspace.path}"`,
        });
      }
      agent = found.agent;
      reused = true;
    } else {
      const createRequest = { workspaceId: workspace.id };
      if (requestedPreset) createRequest.agentPreset = requestedPreset;
      const created = await ctx.sessionController.create(createRequest);
      const found = await ctx.sessionController.resolveAgent(created.sessionId);
      if ('error' in found) {
        return sendJson(res, 500, {
          ok: false,
          code: found.error?.code || 'SESSION_RESOLVE_FAILED',
          error: found.error?.message || `Created session ${created.sessionId} could not be resolved`,
        });
      }
      agent = found.agent;
      reused = false;
      if (title) {
        try {
          await ctx.get?.('sessionTitle')?.rename?.(agent.session, title);
        } catch {
          /* renaming is best-effort */
        }
      }
    }

    // Apply per-session model / reasoningEffort only when explicitly requested (without mutating global default).
    let appliedModel = agent.model?.current?.() ?? null;
    if (requestedProvider && requestedModel) {
      const selectedModel = {
        provider: requestedProvider,
        model: requestedModel,
        ...(requestedReasoning ? { reasoningEffort: requestedReasoning } : {}),
      };
      await ctx.llm.resolveCallConfig(selectedModel);
      agent.model.select(selectedModel);
      appliedModel = selectedModel;
    } else if (requestedReasoning && appliedModel?.provider && appliedModel?.model) {
      const updatedModel = {
        provider: appliedModel.provider,
        model: appliedModel.model,
        reasoningEffort: requestedReasoning,
      };
      await ctx.llm.resolveCallConfig(updatedModel);
      agent.model.select(updatedModel);
      appliedModel = updatedModel;
    }

    const permissionPresets = ctx.get?.('permissionPresets');
    if (permissionPreset && permissionPresets) {
      permissionPresets.resolve(permissionPreset);
      permissionPresets.set(agent.session, permissionPreset);
    }

    const afterSeq = Number(agent.session?.seq ?? 0) - 1;
    managedSessions.add(agent.id);
    const message = Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text: prompt })]),
      source: Object.freeze({ kind: 'user' }),
    });

    if (deliveryMode === 'steer' && typeof agent.steer === 'function') {
      agent.steer(message);
    } else if (typeof agent.followup === 'function') {
      agent.followup(message);
    } else {
      return sendJson(res, 500, {
        ok: false,
        code: 'NO_DELIVERY_METHOD',
        error: `Agent for session "${agent.id}" exposes neither followup nor steer`,
      });
    }

    if (callback) {
      sessionCallbacks.set(agent.id, callback);
      startPushWatcher(agent.id, { afterSeq, callback });
    }

    const actualPreset = ctx.get?.('agentPresets')?.presetForSession?.(agent.session) ?? requestedPreset ?? null;
    return sendJson(res, 200, {
      ok: true,
      sessionId: agent.id,
      workspaceId: workspace.id,
      cwd: workspace.path || cwd,
      preset: actualPreset,
      model: appliedModel,
      afterSeq,
      reused,
      pushRegistered: Boolean(callback),
    });
  }

  async function waitForSessionSettlement(
    sessionId,
    { afterSeq = -1, maxMessages = 50, timeoutMs = 150000, signal, idleState } = {},
  ) {
    const deadlineMs = Date.now() + timeoutMs;
    const tracker = idleState ?? { jobsIdleSince: null, jobsIdleSeq: null, jobsSignature: null };
    const resetJobIdle = () => {
      tracker.jobsIdleSince = null;
      tracker.jobsIdleSeq = null;
      tracker.jobsSignature = null;
    };

    while (!disposed && !signal?.aborted) {
      const earlyInteraction = getPendingInteractionForSession(sessionId);
      if (earlyInteraction) {
        const live = ctx.agents.get(sessionId);
        const extracted = live
          ? extractMessagesFromSession(live, afterSeq, maxMessages)
          : { messages: [], finalText: '', turnEndReason: null, unansweredQuestionCards: [], awaitedJobIds: [] };
        return {
          status: 'input_required',
          sessionId,
          cursor: live ? Number(live.session?.seq ?? 0) - 1 : afterSeq,
          pendingInput: [earlyInteraction.kind],
          interaction: earlyInteraction,
          activeJobs: listActiveJobs(ctx, sessionId),
          ...extracted,
        };
      }

      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        const live = ctx.agents.get(sessionId);
        const activeGoal = inspectActiveGoal(ctx, live);
        const activeJobs = listActiveJobs(ctx, sessionId);
        const waitingOn = activeGoal?.drivable ? 'goal' : activeJobs.length > 0 ? 'jobs' : undefined;
        const extracted = live
          ? extractMessagesFromSession(live, afterSeq, maxMessages)
          : { messages: [], finalText: '', turnEndReason: null, unansweredQuestionCards: [], awaitedJobIds: [] };
        return {
          status: 'running',
          ...(waitingOn ? { waitingOn } : {}),
          ...(activeGoal ? { activeGoal } : {}),
          sessionId,
          cursor: live ? Number(live.session?.seq ?? 0) - 1 : afterSeq,
          activeJobs,
          ...extracted,
        };
      }

      const waitSliceAc = new AbortController();
      const onParentAbort = () => waitSliceAc.abort(signal?.reason);
      signal?.addEventListener('abort', onParentAbort, { once: true });

      let wokenByInteraction = false;
      let removeWaiter = () => {};
      const wakePromise = new Promise((resolveWake) => {
        removeWaiter = addInteractionWaiter(sessionId, () => {
          wokenByInteraction = true;
          waitSliceAc.abort(new Error('Interaction arrived'));
          resolveWake({ reason: 'interaction-arrived' });
        });
      });

      let waitRes;
      try {
        const controllerWait = ctx.sessionController
          .wait({ sessionId, afterSeq, timeoutMs: Math.max(1, remaining), maxMessages }, waitSliceAc.signal)
          .catch((err) => {
            if (wokenByInteraction) return { reason: 'interaction-arrived' };
            throw err;
          });
        waitRes = await Promise.race([controllerWait, wakePromise]);
      } finally {
        removeWaiter();
        signal?.removeEventListener('abort', onParentAbort);
      }

      if (wokenByInteraction || waitRes.reason === 'interaction-arrived') {
        continue;
      }

      if (waitRes.reason === 'input-required') {
        const live = ctx.agents.get(sessionId);
        const extracted = live
          ? extractMessagesFromSession(live, afterSeq, maxMessages)
          : extractMessagesFromWaitOutput(waitRes.output, maxMessages);
        const interaction = getPendingInteractionForSession(sessionId);
        return {
          status: 'input_required',
          sessionId,
          cursor: waitRes.state?.cursor ?? afterSeq,
          pendingInput: waitRes.state?.pendingInput ?? (interaction ? [interaction.kind] : []),
          ...(interaction ? { interaction } : {}),
          activeJobs: listActiveJobs(ctx, sessionId),
          ...extracted,
        };
      }

      if (waitRes.reason === 'timeout') {
        const live = ctx.agents.get(sessionId);
        const activeGoal = inspectActiveGoal(ctx, live);
        const activeJobs = listActiveJobs(ctx, sessionId);
        const waitingOn = activeGoal?.drivable ? 'goal' : activeJobs.length > 0 ? 'jobs' : undefined;
        const extracted = live
          ? extractMessagesFromSession(live, afterSeq, maxMessages)
          : extractMessagesFromWaitOutput(waitRes.output, maxMessages);
        return {
          status: 'running',
          ...(waitingOn ? { waitingOn } : {}),
          ...(activeGoal ? { activeGoal } : {}),
          sessionId,
          cursor: waitRes.state?.cursor ?? afterSeq,
          activeJobs,
          ...extracted,
        };
      }

      const agent = ctx.agents.get(sessionId);
      if (!agent) {
        const extracted = extractMessagesFromWaitOutput(waitRes.output, maxMessages);
        return {
          status: 'completed',
          sessionId,
          cursor: waitRes.state?.cursor ?? afterSeq,
          model: null,
          activeJobs: [],
          ...extracted,
        };
      }

      const hasInbox = (agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0;
      if (hasInbox || agent.status !== 'idle') {
        resetJobIdle();
        const sleepMs = Math.min(250, Math.max(0, deadlineMs - Date.now()));
        if (sleepMs > 0) await delay(sleepMs, signal);
        continue;
      }

      const curSeq = agent.session?.seq;
      if (curSeq !== tracker.jobsIdleSeq) {
        resetJobIdle();
      }

      const subRemaining = deadlineMs - Date.now();
      if (subRemaining <= 0) continue;
      const seqBeforeSub = agent.session?.seq;
      const subOutcome = await waitForProgressingSubagents(agent, subRemaining, signal, sessionId);
      if (subOutcome.kind === 'interaction-arrived') {
        continue;
      }
      if (subOutcome.kind === 'timeout') {
        const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
        return {
          status: 'running',
          waitingOn: 'subagents',
          sessionId,
          cursor: Number(agent.session?.seq ?? 0) - 1,
          activeJobs: listActiveJobs(ctx, sessionId),
          ...extracted,
        };
      }
      if (subOutcome.worked || agent.status !== 'idle' || agent.session?.seq !== seqBeforeSub) {
        if (subOutcome.worked) resetJobIdle();
        continue;
      }

      const sleepForSlice = async (capMs, onExpired) => {
        const sleepMs = Math.min(capMs, Math.max(0, deadlineMs - Date.now()));
        if (sleepMs <= 0) return onExpired();
        await delay(sleepMs, signal);
        return null;
      };

      const activeGoal = inspectActiveGoal(ctx, agent);
      if (activeGoal?.drivable) {
        resetJobIdle();
        const expired = await sleepForSlice(pollSliceMs, () => ({
          status: 'running',
          waitingOn: 'goal',
          activeGoal,
          sessionId,
          cursor: Number(agent.session?.seq ?? 0) - 1,
          activeJobs: listActiveJobs(ctx, agent.id),
          ...extractMessagesFromSession(agent, afterSeq, maxMessages),
        }));
        if (expired) return expired;
        continue;
      }

      const activeJobs = listActiveJobs(ctx, agent.id);
      let residualJobs = [];
      let jobsWarnings = [];
      if (activeJobs.length > 0) {
        const peek = extractMessagesFromSession(agent, afterSeq, maxMessages);
        const returnJobsRunning = () => ({
          status: 'running',
          waitingOn: 'jobs',
          ...(activeGoal ? { activeGoal } : {}),
          sessionId,
          cursor: Number(agent.session?.seq ?? 0) - 1,
          activeJobs,
          ...peek,
        });
        const hasAwaitedRunningJob = activeJobs.some((job) => peek.awaitedJobIds.includes(job.id));
        if (hasAwaitedRunningJob) {
          resetJobIdle();
          const expired = await sleepForSlice(pollSliceMs, returnJobsRunning);
          if (expired) return expired;
          continue;
        }
        if (peek.finalText || peek.turnEndReason) {
          const effectiveGraceMs = hasTerminalReviewStatus(peek.finalText)
            ? activeJobsGraceMs
            : Math.max(activeJobsGraceMs, activeJobsUnfinishedGraceMs);
          const signature = computeJobsActivitySignature(ctx, agent.id);
          if (tracker.jobsIdleSince === null || signature !== tracker.jobsSignature) {
            tracker.jobsIdleSince = Date.now();
            tracker.jobsIdleSeq = curSeq;
            tracker.jobsSignature = signature;
          }
          const elapsedIdle = Date.now() - tracker.jobsIdleSince;
          if (elapsedIdle >= effectiveGraceMs) {
            residualJobs = activeJobs;
            jobsWarnings = [
              'Session became idle with final output while background job(s) remained active; treating review as completed.',
            ];
          } else {
            const capMs = Math.min(pollSliceMs, Math.max(10, effectiveGraceMs - elapsedIdle));
            const expired = await sleepForSlice(capMs, returnJobsRunning);
            if (expired) return expired;
            continue;
          }
        } else {
          resetJobIdle();
          const expired = await sleepForSlice(pollSliceMs, returnJobsRunning);
          if (expired) return expired;
          continue;
        }
      } else {
        resetJobIdle();
      }

      const seqBeforeSettle = agent.session?.seq;
      const settleSlice = Math.min(settleMs, Math.max(0, deadlineMs - Date.now()));
      if (settleSlice > 0) await delay(settleSlice, signal);

      const settledInbox = (agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0;
      const settledJobs = listActiveJobs(ctx, agent.id);
      if (
        settledInbox ||
        agent.status !== 'idle' ||
        (settledJobs.length > 0 && jobsWarnings.length === 0) ||
        agent.session?.seq !== seqBeforeSettle ||
        inspectActiveGoal(ctx, agent)?.drivable
      ) {
        continue;
      }

      const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
      if (extracted.unansweredQuestionCards && extracted.unansweredQuestionCards.length > 0) {
        const lastCard = extracted.unansweredQuestionCards[extracted.unansweredQuestionCards.length - 1];
        return {
          status: 'input_required',
          sessionId,
          cursor: Number(agent.session?.seq ?? 0) - 1,
          pendingInput: ['question_card'],
          interaction: {
            interactionId: `card-${lastCard.callId}`,
            kind: 'question_card',
            toolName: lastCard.toolName,
            title: lastCard.title,
            subtitle: lastCard.subtitle,
            questions: lastCard.questions,
          },
          activeJobs: residualJobs,
          ...(jobsWarnings.length > 0 ? { warnings: jobsWarnings } : {}),
          ...extracted,
        };
      }

      try {
        await ctx.sessions?.flush?.(agent.session);
      } catch {
        /* flush failure should not lose already-committed messages */
      }

      return {
        status: 'completed',
        sessionId,
        cursor: Number(agent.session?.seq ?? 0) - 1,
        model: agent.model?.current?.() ?? null,
        activeJobs: residualJobs,
        ...(jobsWarnings.length > 0 ? { warnings: jobsWarnings } : {}),
        ...extracted,
      };
    }

    return null;
  }

  function startPushWatcher(sessionId, { afterSeq, callback }) {
    const existing = activeWatchers.get(sessionId);
    if (existing) {
      existing.abort(new Error('Replaced by newer watcher'));
    }
    cancelPendingDelivery(sessionId, 'Replaced by newer watcher');
    rememberCallbackToken(callback);
    upsertPersistedWatcher(sessionId, { afterSeq, callback, state: 'watching' });
    appendBridgeLog(
      'info',
      `Watcher started sessionId=${sessionId} afterSeq=${afterSeq} url=${callback.url}`,
      [callback.token],
    );
    const watcherAc = new AbortController();
    activeWatchers.set(sessionId, watcherAc);
    const idleState = { jobsIdleSince: null, jobsIdleSeq: null, jobsSignature: null };

    void (async () => {
      try {
        while (!disposed && !watcherAc.signal.aborted) {
          const result = await waitForSessionSettlement(sessionId, {
            afterSeq,
            maxMessages: 50,
            timeoutMs: 120000,
            signal: watcherAc.signal,
            idleState,
          });
          if (!result || disposed || watcherAc.signal.aborted) break;
          if (result.status === 'running') continue;
          if (result.status === 'completed' || result.status === 'input_required') {
            const activeCb = sessionCallbacks.get(sessionId) || callback;
            const payload = {
              eventId: randomUUID(),
              event: result.status,
              sessionId,
              conversationId: activeCb.conversationId,
              repoPath: activeCb.repoPath ?? null,
              afterSeq,
              ...result,
            };
            const nextAfterSeq =
              result.status === 'input_required' && Number.isSafeInteger(result.cursor) ? result.cursor : afterSeq;
            // Keep the event ID even if shutdown interrupts the first callback before its acknowledgement.
            upsertPersistedWatcher(sessionId, {
              afterSeq: nextAfterSeq,
              callback: activeCb,
              state: 'delivering',
              pendingPayload: payload,
            });
            const delivery = await deliverCallback(activeCb, payload, {
              delays: callbackRetryDelaysMs,
              signal: watcherAc.signal,
            });
            if (disposed || watcherAc.signal.aborted) break;

            if (delivery.ok) {
              sessionCallbacks.set(sessionId, delivery.callback);
              if (result.status === 'completed') {
                removePersistedWatcher(sessionId);
              } else {
                upsertPersistedWatcher(sessionId, {
                  afterSeq: Number.isSafeInteger(result.cursor) ? result.cursor : afterSeq,
                  callback: delivery.callback,
                  state: 'awaiting_respond',
                });
              }
            } else if (delivery.fatal) {
              appendBridgeLog(
                'error',
                `Callback fatal failure; skipping pending_delivery sessionId=${sessionId} event=${payload.event} eventId=${payload.eventId} error=${delivery.error}`,
                [activeCb?.token, delivery.callback?.token],
              );
              if (result.status === 'completed') {
                removePersistedWatcher(sessionId);
              } else {
                upsertPersistedWatcher(sessionId, {
                  afterSeq: Number.isSafeInteger(result.cursor) ? result.cursor : afterSeq,
                  callback: delivery.callback,
                  state: 'awaiting_respond',
                });
              }
            } else {
              sessionCallbacks.set(sessionId, delivery.callback);
              upsertPersistedWatcher(sessionId, {
                afterSeq: nextAfterSeq,
                callback: delivery.callback,
                state: 'pending_delivery',
                pendingPayload: payload,
                firstFailedAt: new Date().toISOString(),
                retryCount: 1,
                lastError: delivery.error,
              });
              appendBridgeLog(
                'warn',
                `Initial callback delivery failed; queued pending_delivery sessionId=${sessionId} event=${payload.event} eventId=${payload.eventId} error=${delivery.error}`,
                [activeCb?.token, delivery.callback?.token],
              );
              schedulePendingDelivery(sessionId);
            }
            break;
          }
        }
      } catch (err) {
        if (!watcherAc.signal.aborted && !disposed) {
          appendBridgeLog(
            'warn',
            `Push watcher error sessionId=${sessionId} error=${err instanceof Error ? err.message : String(err)}`,
            [callback?.token],
          );
          if (err?.code === 'session/not-found' || err?.code === 'SESSION_NOT_FOUND') {
            removePersistedWatcher(sessionId);
          }
        }
      } finally {
        if (activeWatchers.get(sessionId) === watcherAc) {
          activeWatchers.delete(sessionId);
        }
      }
    })();
  }

  async function handleReviewWait(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });

    const afterSeq = Number.isSafeInteger(body.afterSeq) ? body.afterSeq : -1;
    const maxMessages = Number.isSafeInteger(body.maxMessages) && body.maxMessages > 0 ? body.maxMessages : 50;
    const rawTimeout = Number(body.timeoutMs ?? 150000);
    const timeoutMs = Math.max(1000, Math.min(300000, Number.isFinite(rawTimeout) ? Math.floor(rawTimeout) : 150000));

    const ac = new AbortController();
    activeWaits.add(ac);
    const onReqClose = () => {
      if (!res.writableEnded) ac.abort(new Error('Client disconnected'));
    };
    req.on('close', onReqClose);

    try {
      const outcome = await waitForSessionSettlement(sessionId, {
        afterSeq,
        maxMessages,
        timeoutMs,
        signal: ac.signal,
      });
      if (!outcome) {
        return sendJson(res, 499, { ok: false, code: 'WAIT_ABORTED', error: 'Wait aborted' });
      }
      return sendJson(res, 200, { ok: true, ...outcome });
    } finally {
      req.off('close', onReqClose);
      activeWaits.delete(ac);
    }
  }

  async function resolveSessionAgent(sessionId) {
    const live = ctx.agents.get(sessionId);
    if (live) return { agent: live };
    const found = await ctx.sessionController.resolveAgent(sessionId);
    if (!found || 'error' in found || !found.agent) {
      return {
        error: {
          code: found?.error?.code || 'SESSION_NOT_FOUND',
          message: found?.error?.message || `Session "${sessionId}" not found`,
        },
      };
    }
    return { agent: found.agent };
  }

  async function handleReviewMessages(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });
    const afterSeq = Number.isSafeInteger(body.afterSeq) ? body.afterSeq : -1;
    const maxMessages = Number.isSafeInteger(body.maxMessages) && body.maxMessages > 0 ? body.maxMessages : 50;

    const resolved = await resolveSessionAgent(sessionId);
    if (resolved.error) {
      return sendJson(res, 404, { ok: false, code: resolved.error.code, error: resolved.error.message });
    }
    const { agent } = resolved;

    const activeGoal = inspectActiveGoal(ctx, agent);
    const agentRunning = agent.status === 'running';
    const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
    return sendJson(res, 200, {
      ok: true,
      sessionId,
      cursor: Number(agent.session?.seq ?? 0) - 1,
      agentRunning,
      running: agentRunning || Boolean(activeGoal?.drivable),
      activeGoal,
      watcherActive: activeWatchers.has(sessionId),
      watcherState: persistedWatchers[sessionId]?.state ?? null,
      hasCallback: Boolean(sessionCallbacks.get(sessionId)),
      pendingDelivery: pendingDeliveryRetries.has(sessionId),
      activeJobs: listActiveJobs(ctx, sessionId),
      ...extracted,
    });
  }

  async function handleReviewWatch(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });
    const validatedCallback = validateLoopbackCallback(body.callback);
    const effectiveCallback = validatedCallback || sessionCallbacks.get(sessionId) || null;
    if (!effectiveCallback) {
      return sendJson(res, 400, {
        ok: false,
        code: 'BAD_REQUEST',
        error: 'callback is required when no callback is registered for this session',
      });
    }

    const resolved = await resolveSessionAgent(sessionId);
    if (resolved.error) {
      return sendJson(res, 404, { ok: false, code: resolved.error.code, error: resolved.error.message });
    }
    const { agent } = resolved;

    managedSessions.add(sessionId);
    rememberCallbackToken(effectiveCallback);
    sessionCallbacks.set(sessionId, effectiveCallback);

    const activeGoal = inspectActiveGoal(ctx, agent);
    const activeJobs = listActiveJobs(ctx, sessionId);
    const cursor = Number(agent.session?.seq ?? 0) - 1;

    if (activeWatchers.has(sessionId) && body.force !== true) {
      if (validatedCallback && persistedWatchers[sessionId]?.state === 'watching') {
        upsertPersistedWatcher(sessionId, {
          afterSeq: persistedWatchers[sessionId].afterSeq,
          callback: effectiveCallback,
          state: 'watching',
        });
      }
      return sendJson(res, 200, {
        ok: true,
        sessionId,
        alreadyWatching: true,
        pushRegistered: true,
        watcherActive: true,
        activeGoal,
        activeJobs,
        cursor,
      });
    }

    const watchAfterSeq = Number.isSafeInteger(body.afterSeq) ? body.afterSeq : cursor;
    startPushWatcher(sessionId, { afterSeq: watchAfterSeq, callback: effectiveCallback });
    return sendJson(res, 200, {
      ok: true,
      sessionId,
      alreadyWatching: false,
      pushRegistered: true,
      watcherActive: true,
      afterSeq: watchAfterSeq,
      activeGoal,
      activeJobs,
      cursor,
    });
  }

  function onReviewRespondAccepted(sessionId, { afterSeq, callback }) {
    cancelPendingDelivery(sessionId, 'Review responded');
    if (callback) {
      startPushWatcher(sessionId, { afterSeq, callback });
    } else if (persistedWatchers[sessionId]?.state === 'pending_delivery') {
      removePersistedWatcher(sessionId);
    }
  }

  async function handleReviewRespond(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });
    const validatedCallback = validateLoopbackCallback(body.callback);
    const effectiveCallback = validatedCallback || sessionCallbacks.get(sessionId) || null;
    if (effectiveCallback) {
      rememberCallbackToken(effectiveCallback);
      sessionCallbacks.set(sessionId, effectiveCallback);
    }

    const requestedId = typeof body.interactionId === 'string' && body.interactionId.trim() ? body.interactionId.trim() : null;
    const replyText = typeof body.replyText === 'string' && body.replyText.trim() ? body.replyText.trim() : '';

    let target = null;
    if (requestedId && pendingInteractions.has(requestedId)) {
      const candidate = pendingInteractions.get(requestedId);
      if (candidate.sessionId === sessionId) target = candidate;
    } else if (!requestedId) {
      for (const entry of pendingInteractions.values()) {
        if (entry.sessionId === sessionId) {
          target = entry;
          break;
        }
      }
    }

    const agent = ctx.agents.get(sessionId);
    const afterSeq = Number(agent?.session?.seq ?? 0) - 1;

    if (target) {
      if (target.kind === 'question') {
        let answers = [];
        if (Array.isArray(body.answers) && body.answers.length > 0) {
          answers = body.answers.map((a, idx) => ({
            id: String(a?.id ?? target.payload.questions?.[idx]?.id ?? `q${idx + 1}`),
            selected: Array.isArray(a?.selected) ? a.selected.map(String) : [],
            ...(typeof a?.custom === 'string' && a.custom.trim() ? { custom: a.custom.trim() } : {}),
          }));
        } else if (replyText) {
          const qs = Array.isArray(target.payload.questions) && target.payload.questions.length > 0
            ? target.payload.questions
            : [{ id: 'q1', options: [] }];
          answers = qs.map((q) => {
            const matchedOpt = Array.isArray(q.options) ? q.options.find((o) => o.label === replyText) : null;
            return matchedOpt
              ? { id: String(q.id), selected: [matchedOpt.label] }
              : { id: String(q.id), selected: [], custom: replyText };
          });
        } else {
          return sendJson(res, 400, {
            ok: false,
            code: 'BAD_REQUEST',
            error: 'answers or replyText is required to answer a pending question',
          });
        }

        pendingInteractions.delete(target.interactionId);
        target.cleanup();
        target.resolve({ answers });
        onReviewRespondAccepted(sessionId, { afterSeq, callback: effectiveCallback });
        return sendJson(res, 200, {
          ok: true,
          resolved: 'question',
          interactionId: target.interactionId,
          sessionId,
          answers,
          afterSeq,
          pushRegistered: Boolean(effectiveCallback),
        });
      }

      if (target.kind === 'approval') {
        const rawDecision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : '';
        let outcome = null;
        if (['allow', 'approve', 'allowed-once'].includes(rawDecision)) outcome = 'allowed-once';
        else if (['deny', 'reject', 'rejected'].includes(rawDecision)) outcome = 'rejected';
        else if (['cancel', 'cancelled'].includes(rawDecision)) outcome = 'cancelled';
        else if (!rawDecision && replyText) {
          outcome = /^(no|deny|reject|stop|拒绝|取消)/i.test(replyText) ? 'rejected' : 'allowed-once';
        }
        if (!outcome) {
          return sendJson(res, 400, {
            ok: false,
            code: 'BAD_REQUEST',
            error: 'decision ("allow" | "reject" | "cancel") is required to resolve an approval request',
          });
        }

        pendingInteractions.delete(target.interactionId);
        target.cleanup();
        target.resolve(outcome);
        onReviewRespondAccepted(sessionId, { afterSeq, callback: effectiveCallback });
        return sendJson(res, 200, {
          ok: true,
          resolved: 'approval',
          interactionId: target.interactionId,
          sessionId,
          outcome,
          afterSeq,
          pushRegistered: Boolean(effectiveCallback),
        });
      }
    }

    // Fallback 1: resolve via typertGateway pendingRemoteEvents if present
    const gw = ctx.get?.('typertGateway');
    if (gw?.pendingRemoteEvents && typeof gw.settleRemoteEvent === 'function') {
      for (const pending of gw.pendingRemoteEvents.values()) {
        if (String(pending?.frame?.agentId) !== sessionId) continue;
        if (requestedId && pending.id !== requestedId) continue;
        const ev = pending.frame.event;
        if (ev === 'approval/request') {
          const rawDecision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : 'allow';
          const outcome = ['deny', 'reject', 'rejected'].includes(rawDecision)
            ? 'rejected'
            : ['cancel', 'cancelled'].includes(rawDecision)
              ? 'cancelled'
              : 'allowed-once';
          gw.settleRemoteEvent(pending, { kind: 'result', value: outcome });
          onReviewRespondAccepted(sessionId, { afterSeq, callback: effectiveCallback });
          return sendJson(res, 200, {
            ok: true,
            resolved: 'approval',
            via: 'typertGateway',
            interactionId: pending.id,
            sessionId,
            outcome,
            afterSeq,
            pushRegistered: Boolean(effectiveCallback),
          });
        }
        if (ev === 'user-questions/request') {
          const answers = Array.isArray(body.answers) ? body.answers : [{ id: 'q1', selected: [], custom: replyText }];
          gw.settleRemoteEvent(pending, { kind: 'result', value: { answers } });
          onReviewRespondAccepted(sessionId, { afterSeq, callback: effectiveCallback });
          return sendJson(res, 200, {
            ok: true,
            resolved: 'question',
            via: 'typertGateway',
            interactionId: pending.id,
            sessionId,
            answers,
            afterSeq,
            pushRegistered: Boolean(effectiveCallback),
          });
        }
      }
    }

    if (requestedId && LOCAL_INTERACTION_ID.test(requestedId)) {
      return sendJson(res, 409, {
        ok: false,
        code: 'INTERACTION_NOT_PENDING',
        error: 'This bridge interaction is no longer pending; refresh the review state before responding.',
      });
    }

    // Fallback 2: deep-ptc question card or general followup decision
    let targetAgent = agent;
    if (!targetAgent) {
      const found = await ctx.sessionController.resolveAgent(sessionId);
      if ('error' in found) {
        return sendJson(res, 404, {
          ok: false,
          code: found.error?.code || 'SESSION_NOT_FOUND',
          error: found.error?.message || `Session "${sessionId}" not found`,
        });
      }
      targetAgent = found.agent;
    }

    const parts = [];
    if (Array.isArray(body.answers) && body.answers.length > 0) {
      for (const a of body.answers) {
        const chosen = [...(Array.isArray(a?.selected) ? a.selected : []), ...(a?.custom ? [a.custom] : [])].join(', ');
        parts.push(`- ${a?.id || 'question'}: ${chosen || 'confirm'}`);
      }
    }
    if (replyText) parts.push(replyText);
    if (body.decision) parts.push(`审批决策: ${body.decision}`);
    if (parts.length === 0) {
      return sendJson(res, 400, {
        ok: false,
        code: 'BAD_REQUEST',
        error: 'replyText, answers, or decision is required',
      });
    }

    const followupText = [
      '由调用方（Antigravity）代用户做出的决策回复：',
      ...parts,
      '',
      '请按以上决策直接继续完成代码评审、修复与交付，无需再停下来询问。',
    ].join('\n');

    const msgAfterSeq = Number(targetAgent.session?.seq ?? 0) - 1;
    const message = Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text: followupText })]),
      source: Object.freeze({ kind: 'user' }),
    });

    if (typeof targetAgent.followup === 'function') {
      targetAgent.followup(message);
    } else if (typeof targetAgent.steer === 'function') {
      targetAgent.steer(message);
    } else {
      return sendJson(res, 500, { ok: false, code: 'NO_DELIVERY_METHOD', error: 'Agent cannot receive followup' });
    }

    onReviewRespondAccepted(sessionId, { afterSeq: msgAfterSeq, callback: effectiveCallback });
    return sendJson(res, 200, {
      ok: true,
      resolved: 'followup',
      interactionId: requestedId,
      sessionId,
      afterSeq: msgAfterSeq,
      pushRegistered: Boolean(effectiveCallback),
    });
  }

  async function handleReviewCancel(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });

    const existingWatcher = activeWatchers.get(sessionId);
    if (existingWatcher) {
      existingWatcher.abort(new Error('Review cancelled'));
      activeWatchers.delete(sessionId);
    }
    cancelPendingDelivery(sessionId, 'Review cancelled');
    sessionCallbacks.delete(sessionId);
    removePersistedWatcher(sessionId);

    if (typeof ctx.sessionController.cancel === 'function') {
      const result = await ctx.sessionController.cancel({ sessionId });
      return sendJson(res, 200, { ok: true, sessionId, cancelled: true, result: result ?? null });
    }
    const agent = ctx.agents.get(sessionId);
    if (!agent) {
      return sendJson(res, 404, { ok: false, code: 'SESSION_NOT_FOUND', error: `Session "${sessionId}" not found` });
    }
    agent.abort?.();
    return sendJson(res, 200, { ok: true, sessionId, cancelled: true });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const prefix = 'Bearer ';
      const suppliedToken = authHeader.startsWith(prefix) ? authHeader.slice(prefix.length) : '';
      if (!tokensEqual(token, suppliedToken)) {
        return sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Invalid or missing bearer token' });
      }

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/health') return await handleHealth(req, res);
      if (req.method === 'GET' && reqUrl.pathname === '/catalog') return await handleCatalog(req, res);
      if (req.method === 'GET' && reqUrl.pathname === '/sessions') return await handleSessions(reqUrl, res);
      if (req.method === 'POST' && reqUrl.pathname === '/review/start') return await handleReviewStart(req, res);
      if (req.method === 'POST' && reqUrl.pathname === '/review/wait') return await handleReviewWait(req, res);
      if (req.method === 'POST' && reqUrl.pathname === '/review/respond') return await handleReviewRespond(req, res);
      if (req.method === 'POST' && reqUrl.pathname === '/review/messages') return await handleReviewMessages(req, res);
      if (req.method === 'POST' && reqUrl.pathname === '/review/watch') return await handleReviewWatch(req, res);
      if (req.method === 'POST' && reqUrl.pathname === '/review/cancel') return await handleReviewCancel(req, res);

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

  const listenPort = Number(options.port ?? process.env.DSH_ANTIGRAVITY_BRIDGE_PORT ?? 0);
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
    startedAt: new Date().toISOString(),
    version: VERSION,
  };
  writeEndpointAtomic(endpointFile, endpoint);
  appendBridgeLog('info', `Bridge started url=${endpoint.url} version=${VERSION} pid=${process.pid}`);

  function resumePersistedWatchers() {
    for (const entry of Object.values(persistedWatchers)) {
      if (!entry?.sessionId || !entry?.callback) continue;
      rememberCallbackToken(entry.callback);
      managedSessions.add(entry.sessionId);
      sessionCallbacks.set(entry.sessionId, entry.callback);
      if (entry.state === 'watching') {
        appendBridgeLog(
          'info',
          `Resuming watcher sessionId=${entry.sessionId} state=watching afterSeq=${entry.afterSeq} url=${entry.callback.url}`,
          [entry.callback.token],
        );
        startPushWatcher(entry.sessionId, { afterSeq: entry.afterSeq, callback: entry.callback });
      } else if (entry.state === 'pending_delivery') {
        const interactionId = entry.pendingPayload?.interaction?.interactionId;
        if (entry.pendingPayload.event === 'input_required' && LOCAL_INTERACTION_ID.test(interactionId ?? '') &&
            pendingInteractions.get(interactionId)?.sessionId !== entry.sessionId) {
          appendBridgeLog('info', `Rechecking sessionId=${entry.sessionId} after its local interaction ended`);
          startPushWatcher(entry.sessionId, { afterSeq: entry.pendingPayload.afterSeq, callback: entry.callback });
          continue;
        }
        appendBridgeLog(
          'info',
          `Resuming watcher sessionId=${entry.sessionId} state=pending_delivery event=${entry.pendingPayload?.event} eventId=${entry.pendingPayload?.eventId} retryCount=${entry.retryCount ?? 0}`,
          [entry.callback.token],
        );
        schedulePendingDelivery(entry.sessionId, { immediate: true });
      } else if (entry.state === 'awaiting_respond') {
        appendBridgeLog(
          'info',
          `Resuming watcher sessionId=${entry.sessionId} state=awaiting_respond afterSeq=${entry.afterSeq}`,
          [entry.callback.token],
        );
      }
    }
  }
  resumePersistedWatchers();

  async function close({ preserveInteractions = false } = {}) {
    if (disposed) return;
    disposed = true;
    for (const watcherAc of activeWatchers.values()) {
      watcherAc.abort(new Error('Bridge shutting down'));
    }
    activeWatchers.clear();
    for (const entry of pendingDeliveryRetries.values()) {
      entry.ac.abort(new Error('Bridge shutting down'));
    }
    pendingDeliveryRetries.clear();
    sessionCallbacks.clear();
    for (const disposeFn of waterfallDisposers) {
      try {
        disposeFn?.();
      } catch {
        /* ignore disposer errors */
      }
    }
    waterfallDisposers.length = 0;
    for (const [id, entry] of pendingInteractions) {
      if (preserveInteractions && Object.hasOwn(persistedWatchers, entry.sessionId)) continue;
      pendingInteractions.delete(id);
      entry.cleanup?.();
      entry.reject?.(new Error('Bridge shutting down'));
    }
    for (const ac of activeWaits) {
      ac.abort(new Error('Bridge shutting down'));
    }
    activeWaits.clear();
    removeOwnEndpoint(endpointFile, process.pid, token);
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  return { server, endpoint, endpointFile, logFile, close };
}

export function apply(ctx) {
  let instance = null;
  let disposed = false;

  const startup = createBridgeServer(ctx)
    .then((created) => {
      if (disposed) {
        return created.close();
      }
      instance = created;
      ctx.get?.('logger')?.info?.(`antigravity-dsh-bridge listening on ${created.endpoint.url}`);
      return created;
    })
    .catch((error) => {
      ctx.get?.('logger')?.error?.(`antigravity-dsh-bridge failed to start: ${error instanceof Error ? error.message : String(error)}`);
    });

  ctx.effect(() => () => {
    disposed = true;
    if (instance) return instance.close({ preserveInteractions: true });
    return startup.then(() => instance?.close?.({ preserveInteractions: true }));
  }, 'antigravity-dsh-bridge.lifecycle');
}

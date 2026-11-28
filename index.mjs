import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const name = 'antigravity-dsh-bridge';
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'sessions', 'llm'];

const VERSION = '0.3.0';
const MAX_BODY_BYTES = 4 * 1024 * 1024;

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

function extractMessagesFromSession(agent, afterSeq = -1, maxMessages = 50) {
  const session = agent?.session;
  if (!session || typeof session.eventAt !== 'function') {
    return { messages: [], finalText: '', turnEndReason: null };
  }
  const startSeq = Math.max(0, Number.isSafeInteger(afterSeq) ? afterSeq + 1 : 0);
  const totalSeq = Number(session.seq ?? 0);
  const collected = [];
  let finalText = '';
  let turnEndReason = null;

  for (let seq = startSeq; seq < totalSeq; seq += 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === 'assistant/message') {
      const text = extractBlocksText(event.data?.message?.content);
      if (text) {
        finalText = text;
        collected.push({ seq, role: 'assistant', text, time: event.time ?? null });
      }
    } else if (event.type === 'user/message') {
      const text = extractBlocksText(event.data?.message?.content);
      if (text) {
        collected.push({ seq, role: 'user', text, time: event.time ?? null });
      }
    } else if (event.type === 'turn/end') {
      turnEndReason = event.data?.reason ?? null;
    }
  }

  const bounded = maxMessages > 0 && collected.length > maxMessages ? collected.slice(-maxMessages) : collected;
  return { messages: bounded, finalText, turnEndReason };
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

function listActiveJobs(ctx, sessionId) {
  const jobs = ctx.get?.('jobs');
  if (!jobs || typeof jobs.list !== 'function') return [];
  const items = jobs.list(sessionId) ?? [];
  return items
    .filter((job) => job && (job.status === 'running' || job.status === 'stopping'))
    .map((job) => ({
      id: job.id,
      status: job.status,
      command: job.command ?? job.label ?? null,
    }));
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
 * @param {object} [options] - Optional port, endpointPath, settleMs, and pollSliceMs overrides.
 */
export async function createBridgeServer(ctx, options = {}) {
  const token = options.token || randomBytes(32).toString('hex');
  const endpointFile = options.endpointPath || defaultEndpointPath();
  const settleMs = options.settleMs ?? 300;
  const pollSliceMs = options.pollSliceMs ?? 1000;
  const activeWaits = new Set();
  let disposed = false;

  async function handleHealth(_req, res) {
    return sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      version: VERSION,
      hasSubagents: Boolean(ctx.get?.('subagents')),
      hasJobs: Boolean(ctx.get?.('jobs')),
      hasAgentPresets: Boolean(ctx.get?.('agentPresets')),
      hasPermissionPresets: Boolean(ctx.get?.('permissionPresets')),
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
    });
  }

  async function handleReviewWait(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });

    const afterSeq = Number.isSafeInteger(body.afterSeq) ? body.afterSeq : -1;
    const maxMessages = Number.isSafeInteger(body.maxMessages) && body.maxMessages > 0 ? body.maxMessages : 50;
    const rawTimeout = Number(body.timeoutMs ?? 150000);
    const timeoutMs = Math.max(1000, Math.min(300000, Number.isFinite(rawTimeout) ? Math.floor(rawTimeout) : 150000));
    const deadlineMs = Date.now() + timeoutMs;

    const ac = new AbortController();
    activeWaits.add(ac);
    const onReqClose = () => {
      if (!res.writableEnded) ac.abort(new Error('Client disconnected'));
    };
    req.on('close', onReqClose);

    try {
      while (!disposed && !ac.signal.aborted) {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          const live = ctx.agents.get(sessionId);
          const extracted = live ? extractMessagesFromSession(live, afterSeq, maxMessages) : { messages: [], finalText: '', turnEndReason: null };
          return sendJson(res, 200, {
            ok: true,
            status: 'running',
            sessionId,
            cursor: live ? Number(live.session?.seq ?? 0) - 1 : afterSeq,
            activeJobs: listActiveJobs(ctx, sessionId),
            ...extracted,
          });
        }

        const waitRes = await ctx.sessionController.wait(
          { sessionId, afterSeq, timeoutMs: Math.max(1, remaining), maxMessages },
          ac.signal,
        );

        if (waitRes.reason === 'input-required') {
          const live = ctx.agents.get(sessionId);
          const extracted = live
            ? extractMessagesFromSession(live, afterSeq, maxMessages)
            : extractMessagesFromWaitOutput(waitRes.output, maxMessages);
          return sendJson(res, 200, {
            ok: true,
            status: 'input_required',
            sessionId,
            cursor: waitRes.state?.cursor ?? afterSeq,
            pendingInput: waitRes.state?.pendingInput ?? [],
            activeJobs: listActiveJobs(ctx, sessionId),
            ...extracted,
          });
        }

        if (waitRes.reason === 'timeout') {
          const live = ctx.agents.get(sessionId);
          const extracted = live
            ? extractMessagesFromSession(live, afterSeq, maxMessages)
            : extractMessagesFromWaitOutput(waitRes.output, maxMessages);
          return sendJson(res, 200, {
            ok: true,
            status: 'running',
            sessionId,
            cursor: waitRes.state?.cursor ?? afterSeq,
            activeJobs: listActiveJobs(ctx, sessionId),
            ...extracted,
          });
        }

        const agent = ctx.agents.get(sessionId);
        if (!agent) {
          const extracted = extractMessagesFromWaitOutput(waitRes.output, maxMessages);
          return sendJson(res, 200, {
            ok: true,
            status: 'completed',
            sessionId,
            cursor: waitRes.state?.cursor ?? afterSeq,
            model: null,
            activeJobs: [],
            ...extracted,
          });
        }

        const hasInbox = (agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0;
        if (hasInbox || agent.status !== 'idle') {
          const sleepMs = Math.min(250, Math.max(0, deadlineMs - Date.now()));
          if (sleepMs > 0) await delay(sleepMs, ac.signal);
          continue;
        }

        const subagents = ctx.get?.('subagents');
        if (subagents && typeof subagents.waitForTreeWork === 'function') {
          const subRemaining = deadlineMs - Date.now();
          if (subRemaining <= 0) continue;
          const seqBeforeSub = agent.session?.seq;
          let timedOut = false;
          const outcome = await Promise.race([
            subagents.waitForTreeWork(agent).then((worked) => ({ kind: 'done', worked })),
            delay(subRemaining, ac.signal).then(() => {
              timedOut = true;
              return { kind: 'timeout' };
            }),
          ]);
          if (timedOut || outcome.kind === 'timeout') {
            const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
            return sendJson(res, 200, {
              ok: true,
              status: 'running',
              waitingOn: 'subagents',
              sessionId,
              cursor: Number(agent.session?.seq ?? 0) - 1,
              activeJobs: listActiveJobs(ctx, sessionId),
              ...extracted,
            });
          }
          if (outcome.worked || agent.status !== 'idle' || agent.session?.seq !== seqBeforeSub) {
            continue;
          }
        }

        const activeJobs = listActiveJobs(ctx, agent.id);
        if (activeJobs.length > 0) {
          const sleepMs = Math.min(pollSliceMs, Math.max(0, deadlineMs - Date.now()));
          if (sleepMs <= 0) {
            const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
            return sendJson(res, 200, {
              ok: true,
              status: 'running',
              waitingOn: 'jobs',
              sessionId,
              cursor: Number(agent.session?.seq ?? 0) - 1,
              activeJobs,
              ...extracted,
            });
          }
          await delay(sleepMs, ac.signal);
          continue;
        }

        const seqBeforeSettle = agent.session?.seq;
        const settleSlice = Math.min(settleMs, Math.max(0, deadlineMs - Date.now()));
        if (settleSlice > 0) await delay(settleSlice, ac.signal);

        const settledInbox = (agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0;
        const settledJobs = listActiveJobs(ctx, agent.id);
        if (settledInbox || agent.status !== 'idle' || settledJobs.length > 0 || agent.session?.seq !== seqBeforeSettle) {
          continue;
        }

        try {
          await ctx.sessions?.flush?.(agent.session);
        } catch {
          /* flush failure should not lose already-committed messages */
        }

        const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
        return sendJson(res, 200, {
          ok: true,
          status: 'completed',
          sessionId,
          cursor: Number(agent.session?.seq ?? 0) - 1,
          model: agent.model?.current?.() ?? null,
          activeJobs: [],
          ...extracted,
        });
      }

      return sendJson(res, 499, { ok: false, code: 'WAIT_ABORTED', error: 'Wait aborted' });
    } finally {
      req.off('close', onReqClose);
      activeWaits.delete(ac);
    }
  }

  async function handleReviewMessages(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });
    const afterSeq = Number.isSafeInteger(body.afterSeq) ? body.afterSeq : -1;
    const maxMessages = Number.isSafeInteger(body.maxMessages) && body.maxMessages > 0 ? body.maxMessages : 50;

    let agent = ctx.agents.get(sessionId);
    if (!agent) {
      const found = await ctx.sessionController.resolveAgent(sessionId);
      if ('error' in found) {
        return sendJson(res, 404, {
          ok: false,
          code: found.error?.code || 'SESSION_NOT_FOUND',
          error: found.error?.message || `Session "${sessionId}" not found`,
        });
      }
      agent = found.agent;
    }

    const extracted = extractMessagesFromSession(agent, afterSeq, maxMessages);
    return sendJson(res, 200, {
      ok: true,
      sessionId,
      cursor: Number(agent.session?.seq ?? 0) - 1,
      running: agent.status === 'running',
      activeJobs: listActiveJobs(ctx, sessionId),
      ...extracted,
    });
  }

  async function handleReviewCancel(req, res) {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!sessionId) return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'sessionId is required' });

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
      if (req.method === 'POST' && reqUrl.pathname === '/review/messages') return await handleReviewMessages(req, res);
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

  async function close() {
    if (disposed) return;
    disposed = true;
    for (const ac of activeWaits) {
      ac.abort(new Error('Bridge shutting down'));
    }
    activeWaits.clear();
    removeOwnEndpoint(endpointFile, process.pid, token);
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  return { server, endpoint, endpointFile, close };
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
    void startup.then(() => instance?.close?.());
  }, 'antigravity-dsh-bridge.lifecycle');
}

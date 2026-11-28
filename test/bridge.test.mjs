import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeServer } from '../index.mjs';

function createMockHarness() {
  const workspaces = new Map();
  const sessions = new Map();
  const agents = new Map();
  const globalDefaultModel = { provider: 'default-provider', model: 'default-model', reasoningEffort: 'medium' };
  let sessionCounter = 0;
  let workspaceCounter = 0;
  const jobsState = new Map();

  function makeAgent(sessionId, cwd, agentPreset) {
    const events = [];
    let currentModel = { ...globalDefaultModel };
    let permissionPreset = null;
    return {
      id: sessionId,
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      model: {
        current: () => ({ ...currentModel }),
        select: (sel) => {
          currentModel = { ...sel };
        },
      },
      session: {
        id: sessionId,
        header: { id: sessionId, cwd, agentPreset, title: null },
        get seq() {
          return events.length;
        },
        eventAt: (seq) => events[seq],
        pushEvent: (ev) => {
          const entry = { seq: events.length, time: new Date().toISOString(), ...ev };
          events.push(entry);
          return entry;
        },
        setPermissionPreset: (p) => {
          permissionPreset = p;
        },
        getPermissionPreset: () => permissionPreset,
      },
      followupCalls: 0,
      followup(msg) {
        this.followupCalls += 1;
        this.session.pushEvent({ type: 'user/message', data: { message: msg } });
      },
      abort() {
        this.status = 'idle';
      },
    };
  }

  let customWaitHandler = null;
  let customSubagentHandler = null;
  let customSubagentManager = null;
  const listeners = new Map();

  return {
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event) || [];
        listeners.set(
          event,
          cur.filter((item) => item !== fn),
        );
      };
    },
    async waterfall(event, req, fallback) {
      const list = [...(listeners.get(event) || [])];
      let idx = 0;
      const next = async () => {
        if (idx >= list.length) return await fallback();
        const fn = list[idx++];
        return await fn(req, next);
      };
      return await next();
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      async create(dirPath) {
        for (const ws of workspaces.values()) {
          if (ws.path === dirPath) return ws;
        }
        const ws = { id: `ws-${++workspaceCounter}`, path: dirPath };
        workspaces.set(ws.id, ws);
        return ws;
      },
    },
    agents: {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    sessions: {
      flushed: [],
      async flush(session) {
        this.flushed.push(session.id);
      },
    },
    llm: {
      async resolveCallConfig(sel) {
        if (sel.provider === 'invalid') throw new Error('Unknown provider');
        return sel;
      },
    },
    sessionController: {
      selectModelCalls: 0,
      promptCalls: 0,
      cancelled: [],
      async modelCatalog() {
        return {
          default: { ...globalDefaultModel },
          routableProviders: ['default-provider', 'custom-gw'],
          groups: [
            {
              id: 'custom-gw',
              name: 'Custom GW',
              models: [
                {
                  id: 'custom-model',
                  name: 'Custom Model',
                  reasoning: {
                    efforts: [
                      { id: 'off', name: 'Off' },
                      { id: 'xhigh', name: 'XHigh' },
                    ],
                    defaultEffort: 'xhigh',
                  },
                },
              ],
            },
          ],
          failures: [],
        };
      },
      async list() {
        return {
          items: [...sessions.values()].map((a) => ({
            sessionId: a.id,
            cwd: a.session.header.cwd,
            title: a.session.header.title,
            agentPreset: a.session.header.agentPreset,
          })),
        };
      },
      async create({ workspaceId, agentPreset }) {
        const ws = workspaces.get(workspaceId);
        const sessionId = `session-${++sessionCounter}`;
        const agent = makeAgent(sessionId, ws.path, agentPreset ?? 'active-default-preset');
        sessions.set(sessionId, agent);
        agents.set(sessionId, agent);
        return { sessionId, agentPreset: agent.session.header.agentPreset };
      },
      async resolveAgent(sessionId) {
        const agent = agents.get(sessionId);
        if (!agent) return { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } };
        return { agent };
      },
      async selectModel() {
        this.selectModelCalls += 1;
        throw new Error('selectModel must NOT be called');
      },
      async prompt() {
        this.promptCalls += 1;
        throw new Error('sessionController.prompt must NOT be called');
      },
      async wait(req, signal) {
        if (customWaitHandler) return await customWaitHandler(req, signal);
        const agent = agents.get(req.sessionId);
        return {
          reason: 'idle',
          state: { cursor: (agent?.session.seq ?? 0) - 1, pendingInput: [] },
          output: { messages: [] },
        };
      },
      async cancel({ sessionId }) {
        this.cancelled.push(sessionId);
        return { cancelled: true };
      },
    },
    get(serviceName) {
      if (serviceName === 'agentPresets') {
        return {
          defaultId: 'deep-ptc',
          list: async () => [
            { id: 'standard', name: 'Standard' },
            { id: 'deep-ptc', name: 'Deep PTC' },
          ],
          presetForSession: (s) => s.header.agentPreset,
        };
      }
      if (serviceName === 'permissionPresets') {
        return {
          resolve: (p) => p,
          set: (s, p) => s.setPermissionPreset(p),
        };
      }
      if (serviceName === 'sessionTitle') {
        return {
          rename: (s, t) => {
            s.header.title = t;
            return { title: t, eventSeq: 0 };
          },
        };
      }
      if (serviceName === 'jobs') return { list: (id) => jobsState.get(id) ?? [] };
      if (serviceName === 'subagents') {
        return {
          ...(customSubagentManager ? { manager: customSubagentManager } : {}),
          waitForTreeWork: async (agent) => (customSubagentHandler ? await customSubagentHandler(agent) : false),
        };
      }
      return undefined;
    },
    setWaitHandler(fn) {
      customWaitHandler = fn;
    },
    setSubagentHandler(fn) {
      customSubagentHandler = fn;
    },
    setSubagentManager(mgr) {
      customSubagentManager = mgr;
    },
    setJobs(sessionId, list) {
      jobsState.set(sessionId, list);
    },
    getGlobalDefaultModel: () => ({ ...globalDefaultModel }),
  };
}

async function reqJson(url, token, method, path, body) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

test('bridge handles auth, default preset/model, explicit pinning without mutating global default, and reuse', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-bridge-'));
  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });

  const ctx = createMockHarness();
  const bridge = await createBridgeServer(ctx, { endpointPath, settleMs: 20, pollSliceMs: 25 });

  try {
    const unauth = await reqJson(bridge.endpoint.url, null, 'GET', '/health');
    assert.equal(unauth.status, 401);

    const catalogRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/catalog');
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.json.ok, true);
    assert.equal(catalogRes.json.defaultPreset, 'deep-ptc');
    assert.equal(catalogRes.json.presets.length, 2);
    assert.equal(catalogRes.json.models.groups[0].models[0].reasoning.efforts.length, 2);
    assert.equal(catalogRes.json.permissionPresets.length, 3);

    // Default start uses DSH active preset & default model when omitted
    const startDefault = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repoA,
      prompt: 'Review default',
    });
    assert.equal(startDefault.status, 200);
    assert.equal(startDefault.json.preset, 'active-default-preset');
    assert.deepEqual(startDefault.json.model, ctx.getGlobalDefaultModel());

    // Explicit preset + model + reasoningEffort overrides per-session only
    const startPinned = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repoA,
      prompt: 'Review pinned',
      preset: 'deep-ptc',
      provider: 'custom-gw',
      model: 'custom-model',
      reasoningEffort: 'xhigh',
    });
    assert.equal(startPinned.status, 200);
    assert.equal(startPinned.json.preset, 'deep-ptc');
    assert.deepEqual(startPinned.json.model, { provider: 'custom-gw', model: 'custom-model', reasoningEffort: 'xhigh' });
    assert.equal(ctx.sessionController.selectModelCalls, 0);
    assert.equal(ctx.sessionController.promptCalls, 0);
    assert.deepEqual(ctx.getGlobalDefaultModel(), {
      provider: 'default-provider',
      model: 'default-model',
      reasoningEffort: 'medium',
    });

    // Reuse & cwd mismatch
    const reuse = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repoA,
      sessionId: startPinned.json.sessionId,
      prompt: 'Followup',
    });
    assert.equal(reuse.status, 200);
    assert.equal(reuse.json.reused, true);

    const mismatch = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repoB,
      sessionId: startPinned.json.sessionId,
      prompt: 'Wrong repo',
    });
    assert.equal(mismatch.status, 409);
  } finally {
    await bridge.close();
  }

  assert.equal(existsSync(endpointPath), false);
  const ctx2 = createMockHarness();
  const bridge2 = await createBridgeServer(ctx2, { endpointPath, settleMs: 20 });
  writeFileSync(endpointPath, JSON.stringify({ pid: process.pid + 1, token: 'other' }));
  await bridge2.close();
  assert.equal(existsSync(endpointPath), true);
  rmSync(tempRoot, { recursive: true, force: true });
});

test('bridge wait waits through subagents and background jobs and supports input_required', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-wait-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'endpoint.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const bridge = await createBridgeServer(ctx, { endpointPath, settleMs: 20, pollSliceMs: 25 });

  try {
    const start = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Deep review',
    });
    const sid = start.json.sessionId;
    const afterSeq = start.json.afterSeq;
    const agent = ctx.agents.get(sid);

    let subagentPasses = 0;
    ctx.setJobs(sid, [{ id: 'job-1', status: 'running', command: 'npm test' }]);
    ctx.setSubagentHandler(async (ag) => {
      subagentPasses += 1;
      if (subagentPasses === 1) {
        setTimeout(() => {
          ctx.setJobs(sid, []);
          ag.session.pushEvent({
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'Reviewed and merged.' }] } },
          });
          ag.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
        }, 40);
        return true;
      }
      return false;
    });

    const waitDone = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid,
      afterSeq,
      timeoutMs: 5000,
    });
    assert.equal(waitDone.status, 200);
    assert.equal(waitDone.json.status, 'completed');
    assert.equal(waitDone.json.finalText, 'Reviewed and merged.');

    ctx.setSubagentHandler(null);
    ctx.setWaitHandler(async () => ({
      reason: 'input-required',
      state: { cursor: agent.session.seq - 1, pendingInput: [{ id: 'q-1', kind: 'question' }] },
      output: { messages: [] },
    }));
    const waitInput = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid,
      afterSeq,
      timeoutMs: 5000,
    });
    assert.equal(waitInput.json.status, 'input_required');
  } finally {
    await bridge.close();
  }

  rmSync(tempRoot, { recursive: true, force: true });
});

test('bridge intercepts managed session questions/approvals & deep-ptc question cards via /review/respond', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-respond-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'endpoint.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const bridge = await createBridgeServer(ctx, { endpointPath, settleMs: 20, pollSliceMs: 25 });

  try {
    const start = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Review with decisions',
    });
    const sid = start.json.sessionId;
    const afterSeq = start.json.afterSeq;
    const agent = ctx.agents.get(sid);

    // 1. Unmanaged human session's question passes straight through to fallback
    let fallbackCalled = false;
    const humanRes = await ctx.waterfall(
      'user-questions/request',
      { agent: { id: 'human-session-999' }, questions: [{ id: 'q1', question: 'Human?' }] },
      async () => {
        fallbackCalled = true;
        return { answers: [{ id: 'q1', selected: ['HumanUI'] }] };
      },
    );
    assert.equal(fallbackCalled, true);
    assert.deepEqual(humanRes.answers, [{ id: 'q1', selected: ['HumanUI'] }]);

    // 2. Managed session user-questions/request wakes /review/wait & resolves via /review/respond
    ctx.setWaitHandler(async (_req, signal) => {
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
      });
    });

    const questionPromise = ctx.waterfall(
      'user-questions/request',
      {
        agent,
        questions: [
          {
            id: 'merge_strategy',
            question: 'Which merge strategy?',
            options: [{ label: 'Merge commit (Recommended)' }, { label: 'Squash' }],
          },
        ],
      },
      async () => {
        throw new Error('Should not reach fallback for managed session');
      },
    );

    const waitQ = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid,
      afterSeq,
      timeoutMs: 3000,
    });
    assert.equal(waitQ.status, 200);
    assert.equal(waitQ.json.status, 'input_required');
    assert.equal(waitQ.json.interaction.kind, 'question');
    assert.equal(waitQ.json.interaction.questions[0].id, 'merge_strategy');

    const respondQ = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/respond', {
      sessionId: sid,
      interactionId: waitQ.json.interaction.interactionId,
      answers: [{ id: 'merge_strategy', selected: ['Merge commit (Recommended)'] }],
    });
    assert.equal(respondQ.status, 200);
    assert.equal(respondQ.json.resolved, 'question');
    assert.deepEqual(await questionPromise, {
      answers: [{ id: 'merge_strategy', selected: ['Merge commit (Recommended)'] }],
    });

    // 3. Managed session approval/request resolves with allowed-once
    const approvalPromise = ctx.waterfall(
      'approval/request',
      { agent, toolName: 'run_command', callId: 'call-1', reason: 'git push origin main' },
      async () => 'unavailable',
    );
    const waitA = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid,
      afterSeq,
      timeoutMs: 3000,
    });
    assert.equal(waitA.json.status, 'input_required');
    assert.equal(waitA.json.interaction.kind, 'approval');
    assert.equal(waitA.json.interaction.toolName, 'run_command');

    const respondA = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/respond', {
      sessionId: sid,
      interactionId: waitA.json.interaction.interactionId,
      decision: 'allow',
    });
    assert.equal(respondA.status, 200);
    assert.equal(respondA.json.outcome, 'allowed-once');
    assert.equal(await approvalPromise, 'allowed-once');

    // 4. Non-blocking deep-ptc ask_user question card detected on idle & answered via followup
    ctx.setWaitHandler(null);
    agent.session.pushEvent({
      type: 'tool/call',
      data: {
        id: 'tc-card-1',
        name: 'ask_user',
        arguments: JSON.stringify({
          title: '确认修复方案',
          questions: [{ id: 'fix_opt', prompt: '是否顺带修复边界空值检查？', options: [{ label: '是', value: 'yes' }] }],
        }),
      },
    });
    const waitCard = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid,
      afterSeq,
      timeoutMs: 3000,
    });
    assert.equal(waitCard.json.status, 'input_required');
    assert.equal(waitCard.json.interaction.kind, 'question_card');
    assert.equal(waitCard.json.interaction.questions[0].id, 'fix_opt');

    const respondCard = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/respond', {
      sessionId: sid,
      interactionId: waitCard.json.interaction.interactionId,
      answers: [{ id: 'fix_opt', selected: ['yes'] }],
      replyText: '直接修复边界空值检查并补单测。',
    });
    assert.equal(respondCard.status, 200);
    assert.equal(respondCard.json.resolved, 'followup');

    // After followup user/message, wait returns completed cleanly
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '已按决策修复并推送。' }] } },
    });
    const waitFinal = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid,
      afterSeq: respondCard.json.afterSeq,
      timeoutMs: 3000,
    });
    assert.equal(waitFinal.json.status, 'completed');
    assert.equal(waitFinal.json.finalText, '已按决策修复并推送。');
  } finally {
    await bridge.close();
  }

  rmSync(tempRoot, { recursive: true, force: true });
});

test('bridge ignores idle resident subagents, settles residual activeJobs after grace period, and pushes callbacks to loopback notifier', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-push-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'endpoint.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    settleMs: 15,
    pollSliceMs: 20,
    activeJobsGraceMs: 60,
  });

  // Mock loopback Sidecar notifier receiver
  const deliveredEvents = [];
  const notifierToken = 'notifier-secret';
  const notifierServer = (await import('node:http')).default.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${notifierToken}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    deliveredEvents.push(payload);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, delivered: true }));
  });
  await new Promise((r) => notifierServer.listen(0, '127.0.0.1', r));
  const notifierPort = notifierServer.address().port;

  try {
    // 1. Reject non-loopback callback URL
    const badCb = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Bad callback',
      callback: { url: 'https://example.com/hook', token: 't', conversationId: 'conv-bad' },
    });
    assert.equal(badCb.status, 400);
    assert.equal(badCb.json.code, 'INVALID_CALLBACK');

    // 2. Idle local resident subagent must NOT hang completion, whereas running subagent is awaited
    const startSub = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Check resident subagents',
    });
    const subSid = startSub.json.sessionId;
    const subAgent = ctx.agents.get(subSid);
    const neverSettled = new Promise(() => {});
    const residentMap = new Map();
    const childIdle = {
      root: subAgent,
      kind: 'local',
      handle: { agent: { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, whenIdle: async () => {} } },
      result: { promise: neverSettled },
    };
    residentMap.set('child-idle', childIdle);
    ctx.setSubagentManager({
      materializations: new Set(),
      resident: residentMap,
    });
    subAgent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Idle resident did not hang.' }] } },
    });
    subAgent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const waitSub = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: subSid,
      afterSeq: startSub.json.afterSeq,
      timeoutMs: 2000,
    });
    assert.equal(waitSub.status, 200);
    assert.equal(waitSub.json.status, 'completed');
    assert.equal(waitSub.json.finalText, 'Idle resident did not hang.');
    ctx.setSubagentManager(null);

    // 3. Residual activeJobs with final output settles after activeJobsGraceMs
    const startJob = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Check residual job',
    });
    const jobSid = startJob.json.sessionId;
    const jobAgent = ctx.agents.get(jobSid);
    ctx.setJobs(jobSid, [{ id: 'dev-srv', status: 'running', command: 'npm run dev' }]);
    jobAgent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Done with residual dev server.' }] } },
    });
    jobAgent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const waitJobs = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: jobSid,
      afterSeq: startJob.json.afterSeq,
      timeoutMs: 2000,
    });
    assert.equal(waitJobs.status, 200);
    assert.equal(waitJobs.json.status, 'completed');
    assert.equal(waitJobs.json.finalText, 'Done with residual dev server.');
    assert.equal(waitJobs.json.activeJobs.length, 1);
    assert.ok(Array.isArray(waitJobs.json.warnings) && waitJobs.json.warnings[0].includes('background job'));

    // 4. Push callback delivers input_required -> /review/respond re-arms -> completed
    ctx.setWaitHandler(async (_req, signal) => {
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
      });
    });

    const startPush = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Review with push',
      callback: {
        url: `http://127.0.0.1:${notifierPort}/dsh-event`,
        token: notifierToken,
        conversationId: 'conv-push-1',
        repoPath: repo,
      },
    });
    assert.equal(startPush.status, 200);
    assert.equal(startPush.json.pushRegistered, true);
    const pushSid = startPush.json.sessionId;
    const pushAgent = ctx.agents.get(pushSid);

    const qPromise = ctx.waterfall(
      'user-questions/request',
      { agent: pushAgent, questions: [{ id: 'q_push', question: 'Proceed push?', options: [{ label: 'Yes' }] }] },
      async () => {
        throw new Error('Unexpected fallback');
      },
    );

    const deadline1 = Date.now() + 3000;
    while (deliveredEvents.length < 1 && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(deliveredEvents.length, 1);
    assert.equal(deliveredEvents[0].event, 'input_required');
    assert.equal(deliveredEvents[0].conversationId, 'conv-push-1');
    assert.equal(deliveredEvents[0].interaction.kind, 'question');

    let releaseCompletion;
    const holdCompletion = new Promise((r) => {
      releaseCompletion = r;
    });
    ctx.setWaitHandler(async (_req, signal) => {
      await Promise.race([
        holdCompletion,
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
        }),
      ]);
      return { reason: 'idle', state: { cursor: pushAgent.session.seq - 1, pendingInput: [] }, output: { messages: [] } };
    });

    const respondPush = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/respond', {
      sessionId: pushSid,
      interactionId: deliveredEvents[0].interaction.interactionId,
      answers: [{ id: 'q_push', selected: ['Yes'] }],
    });
    assert.equal(respondPush.status, 200);
    assert.equal(respondPush.json.pushRegistered, true);
    await qPromise;

    pushAgent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Push review done!' }] } },
    });
    pushAgent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
    ctx.setWaitHandler(null);
    releaseCompletion();

    const deadline2 = Date.now() + 3000;
    while (deliveredEvents.length < 2 && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(deliveredEvents.length, 2);
    assert.equal(deliveredEvents[1].event, 'completed');
    assert.equal(deliveredEvents[1].conversationId, 'conv-push-1');
    assert.equal(deliveredEvents[1].finalText, 'Push review done!');
  } finally {
    await bridge.close();
    await new Promise((r) => notifierServer.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('bridge persists watchers across hot-reload and refreshes rotated sidecar endpoint on retry', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-reload-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  const sidecarEndpointPath = join(tempRoot, 'sidecar-endpoint.json');
  mkdirSync(repo, { recursive: true });

  const httpMod = (await import('node:http')).default;
  const ctx = createMockHarness();

  // Notifier 1 on port A / token A
  const events1 = [];
  const srv1 = httpMod.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer tok-1') {
      res.statusCode = 401;
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    events1.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  const port1 = srv1.address().port;
  writeFileSync(
    sidecarEndpointPath,
    JSON.stringify({ url: `http://127.0.0.1:${port1}`, token: 'tok-1', pid: process.pid }),
    'utf8',
  );

  // Hold session in running state while bridgeA runs
  let holdRunning = true;
  ctx.setWaitHandler(async (_req, signal) => {
    while (holdRunning && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (signal.aborted) throw signal.reason || new Error('aborted');
    return { reason: 'idle', state: { cursor: 0, pendingInput: [] }, output: { messages: [] } };
  });

  const bridgeA = await createBridgeServer(ctx, { endpointPath, watchersPath, settleMs: 15, pollSliceMs: 20 });
  let bridgeB = null;
  let srv2 = null;

  try {
    const startRes = await reqJson(bridgeA.endpoint.url, bridgeA.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Reload resilience test',
      callback: {
        url: `http://127.0.0.1:${port1}/dsh-event`,
        token: 'tok-1',
        sidecarEndpointPath,
        conversationId: 'conv-reload-1',
        repoPath: repo,
      },
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.pushRegistered, true);
    const sid = startRes.json.sessionId;
    const agent = ctx.agents.get(sid);

    assert.equal(existsSync(watchersPath), true);
    const persistedBefore = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(persistedBefore.sessions[sid].state, 'watching');

    // Simulate DSH plugin hot-reload AND Sidecar restarting on new port/token
    await bridgeA.close();
    await new Promise((r) => srv1.close(r));

    const events2 = [];
    srv2 = httpMod.createServer(async (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer tok-2');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      events2.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
    const port2 = srv2.address().port;
    writeFileSync(
      sidecarEndpointPath,
      JSON.stringify({ url: `http://127.0.0.1:${port2}`, token: 'tok-2', pid: process.pid }),
      'utf8',
    );

    // Session finishes while bridge is reloading
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Completed across reload!' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
    holdRunning = false;
    ctx.setWaitHandler(null);

    // New bridge instance comes online -> auto-resumes watchers.json, refreshes sidecar endpoint, delivers event
    bridgeB = await createBridgeServer(ctx, { endpointPath, watchersPath, settleMs: 15, pollSliceMs: 20 });

    const deadline = Date.now() + 4000;
    while (events2.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(events1.length, 0);
    assert.equal(events2.length, 1);
    assert.equal(events2[0].event, 'completed');
    assert.equal(events2[0].sessionId, sid);
    assert.equal(events2[0].conversationId, 'conv-reload-1');
    assert.equal(events2[0].finalText, 'Completed across reload!');

    // Persisted watcher is cleaned up after delivery
    const persistedAfter = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(persistedAfter.sessions[sid], undefined);
  } finally {
    holdRunning = false;
    if (bridgeB) await bridgeB.close();
    await new Promise((r) => {
      if (srv1.listening) srv1.close(r);
      else r();
    });
    if (srv2) await new Promise((r) => srv2.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

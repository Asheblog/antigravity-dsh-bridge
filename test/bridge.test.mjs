import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  const goalsState = new Map();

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
      if (serviceName === 'goals') {
        return {
          get: (agent) => (agent ? goalsState.get(agent.id ?? agent) ?? null : null),
        };
      }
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
    setGoal(sessionId, goal) {
      if (goal == null) goalsState.delete(sessionId);
      else goalsState.set(sessionId, goal);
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

    // 3. Residual activeJobs with terminal review status settles after activeJobsGraceMs
    const startJob = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Check residual job',
    });
    const jobSid = startJob.json.sessionId;
    const jobAgent = ctx.agents.get(jobSid);
    ctx.setJobs(jobSid, [{ id: 'dev-srv', status: 'running', command: 'npm run dev' }]);
    jobAgent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Done with residual dev server.\nstatus: fixed_and_pushed' }] } },
    });
    jobAgent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const waitJobs = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: jobSid,
      afterSeq: startJob.json.afterSeq,
      timeoutMs: 2000,
    });
    assert.equal(waitJobs.status, 200);
    assert.equal(waitJobs.json.status, 'completed');
    assert.equal(waitJobs.json.finalText, 'Done with residual dev server.\nstatus: fixed_and_pushed');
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
  let rejectedByOldEndpoint = 0;
  let oldEndpointRotated = false;
  const srv1 = httpMod.createServer(async (req, res) => {
    if (oldEndpointRotated || req.headers.authorization !== 'Bearer tok-1') {
      rejectedByOldEndpoint += 1;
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
    oldEndpointRotated = true;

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
    assert.equal(rejectedByOldEndpoint, 1);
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

async function waitUntil(predicate, timeoutMs = 4000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return await predicate();
}

test('bridge replays the same event when reloaded before its first callback response', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'antigravity-dsh-before-ack-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const ctx = createMockHarness();
  const received = [];
  const receiver = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (received.length > 1) res.end();
  });
  let bridge;
  t.after(async () => {
    await bridge?.close();
    receiver.closeAllConnections();
    await new Promise((r) => receiver.close(r));
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const options = { endpointPath: join(root, 'state', 'endpoint.json'), settleMs: 5, callbackRetryDelaysMs: [0] };
  bridge = await createBridgeServer(ctx, options);
  const { json } = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
    cwd: repo,
    prompt: 'Reload before callback confirmation',
    callback: {
      url: `http://127.0.0.1:${receiver.address().port}/dsh-event`,
      token: 'before-ack-token',
      conversationId: 'conv-before-ack',
    },
  });
  const agent = ctx.agents.get(json.sessionId);
  agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
  assert.equal(await waitUntil(() => received.length === 1), true);
  await bridge.close();
  bridge = await createBridgeServer(ctx, options);
  assert.equal(await waitUntil(() => received.length === 2), true);
  assert.deepEqual(received[1], received[0]);
});

test('bridge queues pending_delivery on failure, refreshes rotated sidecar with same eventId, and writes redacted bridge.log', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-pending-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  const logPath = join(tempRoot, 'state', 'bridge.log');
  const sidecarEndpointPath = join(tempRoot, 'sidecar-endpoint.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const seenFailedIds = [];
  const srv1 = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenFailedIds.push(body.eventId);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: false,
        code: 'INTERNAL_ERROR',
        error: `agentapi exited 1: Bearer secret-tok-alpha ${'x'.repeat(551)} secret-tok-alpha`,
        stderr: 'connection refused',
        exitCode: 1,
      }),
    );
  });
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  const port1 = srv1.address().port;
  writeFileSync(
    sidecarEndpointPath,
    JSON.stringify({ url: `http://127.0.0.1:${port1}`, token: 'secret-tok-alpha', pid: process.pid }),
    'utf8',
  );

  const delivered2 = [];
  let srv2 = null;
  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    logPath,
    settleMs: 15,
    pollSliceMs: 20,
    callbackTimeoutMs: 500,
    callbackRetryDelaysMs: [0, 10],
    pendingDeliveryBackoffMs: [40, 60],
    pendingDeliveryMaxAgeMs: 10000,
  });

  try {
    const startRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Pending delivery test',
      callback: {
        url: `http://127.0.0.1:${port1}/dsh-event`,
        token: 'secret-tok-alpha',
        sidecarEndpointPath,
        conversationId: 'conv-pending-1',
        repoPath: repo,
      },
    });
    assert.equal(startRes.status, 200);
    const sid = startRes.json.sessionId;
    const agent = ctx.agents.get(sid);

    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Completed despite transient outage.' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const persisted = await waitUntil(() => {
      if (!existsSync(watchersPath)) return null;
      const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return parsed.sessions?.[sid]?.state === 'pending_delivery' ? parsed.sessions[sid] : null;
    });
    assert.ok(persisted, 'expected pending_delivery entry in watchers.json');
    assert.equal(persisted.pendingPayload.event, 'completed');
    assert.equal(persisted.pendingPayload.sessionId, sid);
    assert.ok(persisted.pendingPayload.eventId);
    assert.match(persisted.lastError, /agentapi exited 1/);
    assert.equal(persisted.lastError.includes('secret-tok-'), false);
    assert.doesNotMatch(readFileSync(logPath, 'utf8'), /secret-tok-/);
    assert.ok(seenFailedIds.length >= 2);
    for (const id of seenFailedIds) assert.equal(id, persisted.pendingPayload.eventId);

    const healthPending = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
    assert.equal(healthPending.status, 200);
    assert.equal(healthPending.json.version, '0.5.4');
    assert.equal(healthPending.json.pendingDeliveries, 1);

    // Bring up rotated notifier 2 and update sidecar-endpoint.json
    srv2 = http.createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer secret-tok-beta') {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      delivered2.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
    const port2 = srv2.address().port;
    writeFileSync(
      sidecarEndpointPath,
      JSON.stringify({ url: `http://127.0.0.1:${port2}`, token: 'secret-tok-beta', pid: process.pid }),
      'utf8',
    );

    const recovered = await waitUntil(() => {
      if (delivered2.length < 1) return false;
      const after = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return after.sessions?.[sid] === undefined;
    });
    assert.equal(recovered, true);
    assert.equal(delivered2.length, 1);
    assert.equal(delivered2[0].eventId, persisted.pendingPayload.eventId);
    assert.equal(delivered2[0].event, 'completed');
    assert.equal(delivered2[0].finalText, 'Completed despite transient outage.');

    const healthRecovered = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
    assert.equal(healthRecovered.status, 200);
    assert.equal(healthRecovered.json.pendingDeliveries, 0);

    // Verify bridge.log has startup, failure, and recovery lines without leaking tokens
    const logText = readFileSync(logPath, 'utf8');
    assert.match(logText, /Bridge started .*version=0\.5\.4/);
    assert.match(logText, /Callback attempt failed .*agentapi exited 1/);
    assert.match(logText, /Recovered pending_delivery/);
    assert.match(logText, /Bearer \[REDACTED\]/);
    assert.equal(logText.includes(bridge.endpoint.token), false);
    assert.equal(logText.includes('secret-tok-alpha'), false);
    assert.equal(logText.includes('secret-tok-beta'), false);
  } finally {
    await bridge.close();
    await new Promise((r) => srv1.close(r));
    if (srv2) await new Promise((r) => srv2.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('pending_delivery survives bridge hot-reload for completed and input_required events', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-pending-reload-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  const logPath = join(tempRoot, 'state', 'bridge.log');
  const sidecarEndpointPath = join(tempRoot, 'sidecar-endpoint.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const srv1 = http.createServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'sidecar shutting down' }));
  });
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  const port1 = srv1.address().port;
  writeFileSync(
    sidecarEndpointPath,
    JSON.stringify({ url: `http://127.0.0.1:${port1}`, token: 'reload-tok-1', pid: process.pid }),
    'utf8',
  );

  let holdWait = true;
  ctx.setWaitHandler(async (_req, signal) => {
    while (holdWait && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (signal.aborted) throw signal.reason || new Error('aborted');
    return { reason: 'idle', state: { cursor: 0, pendingInput: [] }, output: { messages: [] } };
  });

  const bridgeA = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    logPath,
    settleMs: 15,
    pollSliceMs: 20,
    callbackTimeoutMs: 500,
    callbackRetryDelaysMs: [0],
    pendingDeliveryBackoffMs: [60000],
  });
  let bridgeB = null;
  let srv2 = null;
  let qPromise = null;

  try {
    // Session 1: input_required enters pending_delivery
    const start1 = await reqJson(bridgeA.endpoint.url, bridgeA.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Question during reload',
      callback: {
        url: `http://127.0.0.1:${port1}/dsh-event`,
        token: 'reload-tok-1',
        sidecarEndpointPath,
        conversationId: 'conv-reload-q',
      },
    });
    const sid1 = start1.json.sessionId;
    const agent1 = ctx.agents.get(sid1);
    qPromise = ctx.waterfall(
      'user-questions/request',
      { agent: agent1, questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }] }] },
      async () => {
        throw new Error('Unexpected fallback');
      },
    );

    // Session 2: completed enters pending_delivery
    const start2 = await reqJson(bridgeA.endpoint.url, bridgeA.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Complete during reload',
      callback: {
        url: `http://127.0.0.1:${port1}/dsh-event`,
        token: 'reload-tok-1',
        sidecarEndpointPath,
        conversationId: 'conv-reload-c',
      },
    });
    const sid2 = start2.json.sessionId;
    const agent2 = ctx.agents.get(sid2);
    holdWait = false;
    ctx.setWaitHandler(null);
    agent2.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Done before restart.' }] } },
    });
    agent2.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const persistedBoth = await waitUntil(() => {
      if (!existsSync(watchersPath)) return null;
      const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
      const s1 = parsed.sessions?.[sid1];
      const s2 = parsed.sessions?.[sid2];
      return s1?.state === 'pending_delivery' && s2?.state === 'pending_delivery' ? { s1, s2 } : null;
    });
    assert.ok(persistedBoth, 'both sessions should persist pending_delivery');
    const eventId1 = persistedBoth.s1.pendingPayload.eventId;
    const eventId2 = persistedBoth.s2.pendingPayload.eventId;

    // Hot-reload bridgeA -> bridgeB while watchers.json holds pending_delivery
    // Observe a rejection immediately so cleanup remains safe if the bridge cancels the live question.
    const questionOutcome = qPromise.then((answer) => ({ answer }), (error) => ({ error }));
    await bridgeA.close({ preserveInteractions: true });
    await new Promise((r) => srv1.close(r));

    const persistedAcrossClose = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(persistedAcrossClose.sessions[sid1].state, 'pending_delivery');
    assert.equal(persistedAcrossClose.sessions[sid2].state, 'pending_delivery');

    const delivered = [];
    srv2 = http.createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer reload-tok-2') {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
    const port2 = srv2.address().port;
    writeFileSync(
      sidecarEndpointPath,
      JSON.stringify({ url: `http://127.0.0.1:${port2}`, token: 'reload-tok-2', pid: process.pid }),
      'utf8',
    );

    bridgeB = await createBridgeServer(ctx, {
      endpointPath,
      watchersPath,
      logPath,
      settleMs: 15,
      pollSliceMs: 20,
      callbackTimeoutMs: 500,
      callbackRetryDelaysMs: [0],
      pendingDeliveryBackoffMs: [50],
    });

    const settled = await waitUntil(() => {
      if (delivered.length < 2) return false;
      const after = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return after.sessions?.[sid1]?.state === 'awaiting_respond' && after.sessions?.[sid2] === undefined;
    });
    assert.equal(settled, true);

    const byEventId = new Map(delivered.map((d) => [d.eventId, d]));
    assert.equal(byEventId.get(eventId1)?.event, 'input_required');
    assert.equal(byEventId.get(eventId2)?.event, 'completed');

    const afterReload = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(afterReload.sessions[sid1].state, 'awaiting_respond');
    assert.equal(afterReload.sessions[sid1].pendingPayload, undefined);
    assert.equal(afterReload.sessions[sid1].firstFailedAt, undefined);
    assert.equal(afterReload.sessions[sid2], undefined);

    const healthAfter = await reqJson(bridgeB.endpoint.url, bridgeB.endpoint.token, 'GET', '/health');
    assert.equal(healthAfter.json.pendingDeliveries, 0);
    const followupsBeforeRespond = agent1.followupCalls;
    const response = await reqJson(bridgeB.endpoint.url, bridgeB.endpoint.token, 'POST', '/review/respond', {
      sessionId: sid1,
      interactionId: byEventId.get(eventId1).interaction.interactionId,
      replyText: 'Yes',
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.resolved, 'question');
    assert.deepEqual(await questionOutcome, { answer: { answers: [{ id: 'q1', selected: ['Yes'] }] } });
    assert.equal(agent1.followupCalls, followupsBeforeRespond);
  } finally {
    holdWait = false;
    if (bridgeB) await bridgeB.close();
    else await bridgeA.close();
    await new Promise((r) => {
      if (srv1.listening) srv1.close(r);
      else r();
    });
    if (srv2) await new Promise((r) => srv2.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('GET /health nudges sleeping pending_delivery retry (<500ms after /health)', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-nudge-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  let shouldSucceed = false;
  let failedAttempts = 0;
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!shouldSucceed) {
      failedAttempts += 1;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not ready yet' }));
      return;
    }
    delivered.push(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 15,
    pollSliceMs: 20,
    callbackTimeoutMs: 500,
    callbackRetryDelaysMs: [0],
    pendingDeliveryBackoffMs: [60000],
  });

  try {
    const startRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Health nudge test',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'nudge-tok-1',
        conversationId: 'conv-nudge-1',
      },
    });
    const sid = startRes.json.sessionId;
    const agent = ctx.agents.get(sid);
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Nudge me!' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const persisted = await waitUntil(() => {
      if (!existsSync(watchersPath)) return null;
      const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return parsed.sessions?.[sid]?.state === 'pending_delivery' ? parsed.sessions[sid] : null;
    });
    assert.ok(persisted);

    // Confirm it stays sleeping on 60s backoff before /health
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(delivered.length, 0);

    shouldSucceed = true;
    const t0 = Date.now();
    const health = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.pendingDeliveries, 1);

    const done = await waitUntil(() => delivered.length === 1, 1000, 10);
    assert.equal(done, true);
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 500, `expected <500ms after /health nudge, got ${elapsedMs}ms`);

    const cleaned = await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return parsed.sessions?.[sid] === undefined;
    });
    assert.equal(cleaned, true);

    // A new event may be nudged once, but health polling must not erase its backoff.
    shouldSucceed = false;
    const second = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Health polling test',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'nudge-tok-1',
        conversationId: 'conv-nudge-2',
      },
    });
    const secondId = second.json.sessionId;
    ctx.agents.get(secondId).session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
    const retryCount = () => JSON.parse(readFileSync(watchersPath, 'utf8')).sessions[secondId]?.retryCount;
    assert.equal(await waitUntil(() => retryCount() === 1), true);
    const previousFailures = failedAttempts;
    await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
    assert.equal(await waitUntil(() => retryCount() === 2), true);
    for (let i = 0; i < 3; i++) {
      await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(failedAttempts, previousFailures + 1);
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('/review/cancel aborts pending_delivery retry and removes watcher from watchers.json', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-cancel-pending-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  const logPath = join(tempRoot, 'state', 'bridge.log');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  let trackAfterCancel = false;
  let hitsAfterCancel = 0;
  const srv = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* drain */
    }
    if (trackAfterCancel) {
      hitsAfterCancel += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'down' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    logPath,
    settleMs: 15,
    pollSliceMs: 20,
    callbackTimeoutMs: 500,
    callbackRetryDelaysMs: [0],
    pendingDeliveryBackoffMs: [60000],
  });

  try {
    const startRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Cancel pending test',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'cancel-tok-1',
        conversationId: 'conv-cancel-1',
      },
    });
    const sid = startRes.json.sessionId;
    const agent = ctx.agents.get(sid);
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'To be cancelled.' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const persisted = await waitUntil(() => {
      if (!existsSync(watchersPath)) return null;
      const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return parsed.sessions?.[sid]?.state === 'pending_delivery' ? parsed.sessions[sid] : null;
    });
    assert.ok(persisted);

    trackAfterCancel = true;
    const cancelRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/cancel', {
      sessionId: sid,
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.cancelled, true);

    const afterCancel = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(afterCancel.sessions?.[sid], undefined);

    const health = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
    assert.equal(health.json.pendingDeliveries, 0);

    await new Promise((r) => setTimeout(r, 100));
    assert.equal(hitsAfterCancel, 0);

    const logText = readFileSync(logPath, 'utf8');
    assert.match(logText, /Cancelled pending_delivery/);
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('bridge treats 400/413/422 as fatal, expires stale pending_delivery after maxAgeMs, and rotates bridge.log', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-fatal-expire-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  const logPath = join(tempRoot, 'state', 'bridge.log');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  let mode = 400;
  let requestCount = 0;
  const srv = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* drain */
    }
    requestCount += 1;
    res.writeHead(mode, {
      'Content-Type': 'application/json',
      ...(mode === 307 && { Location: '/different-target' }),
    });
    res.end(JSON.stringify({ ok: false, error: `Callback rejected with ${mode}` }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    logPath,
    maxLogBytes: 250,
    settleMs: 15,
    pollSliceMs: 20,
    callbackTimeoutMs: 500,
    callbackRetryDelaysMs: [0, 10, 10],
    pendingDeliveryBackoffMs: [25],
    pendingDeliveryMaxAgeMs: 90,
  });

  try {
    for (const status of [400, 404, 307]) {
      mode = status;
      const previousCount = requestCount;
      const startFatal = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
        cwd: repo,
        prompt: `Non-retryable ${status} test`,
        callback: {
          url: `http://127.0.0.1:${port}/dsh-event`,
          token: 'fatal-tok-1',
          conversationId: 'conv-fatal-1',
        },
      });
      const fatalSid = startFatal.json.sessionId;
      ctx.agents.get(fatalSid).session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
      assert.equal(await waitUntil(() => !JSON.parse(readFileSync(watchersPath, 'utf8')).sessions[fatalSid]), true);
      assert.equal(requestCount, previousCount + 1);
      const health = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
      assert.equal(health.json.pendingDeliveries, 0);
    }

    // Retryable 503 expires after pendingDeliveryMaxAgeMs.
    mode = 503;
    const startExp = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Expire test',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'expire-tok-1',
        conversationId: 'conv-expire-1',
      },
    });
    const expSid = startExp.json.sessionId;
    const expAgent = ctx.agents.get(expSid);
    expAgent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Expire output' }] } },
    });
    expAgent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const expiredCleaned = await waitUntil(
      () => {
        const log1 = existsSync(`${logPath}.1`) ? readFileSync(`${logPath}.1`, 'utf8') : '';
        const logMain = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
        const combined = `${log1}\n${logMain}`;
        if (!combined.includes('Expired pending_delivery dropped')) return false;
        const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
        return parsed.sessions?.[expSid] === undefined;
      },
      3000,
      20,
    );
    assert.equal(expiredCleaned, true);
    assert.equal(existsSync(`${logPath}.1`), true);
    assert.ok(statSync(logPath).size < 1024);
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('/review/respond cancels active pending_delivery and startup prunes invalid or expired pending_delivery entries', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-respond-pending-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  const logPath = join(tempRoot, 'state', 'bridge.log');
  mkdirSync(join(tempRoot, 'state'), { recursive: true });
  mkdirSync(repo, { recursive: true });

  // Pre-seed watchers.json with one invalid pendingPayload and one expired firstFailedAt
  const nowIso = new Date().toISOString();
  const expiredIso = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(
    watchersPath,
    JSON.stringify({
      sessions: {
        'bad-pending': {
          sessionId: 'bad-pending',
          afterSeq: -1,
          callback: { url: 'http://127.0.0.1:9999/dsh-event', token: 'tok-bad', conversationId: 'conv-bad' },
          state: 'pending_delivery',
          pendingPayload: { eventId: '', event: 'completed', sessionId: 'bad-pending' },
          firstFailedAt: nowIso,
          updatedAt: nowIso,
        },
        'expired-pending': {
          sessionId: 'expired-pending',
          afterSeq: -1,
          callback: { url: 'http://127.0.0.1:9999/dsh-event', token: 'tok-exp', conversationId: 'conv-exp' },
          state: 'pending_delivery',
          pendingPayload: { eventId: 'ev-exp', event: 'completed', sessionId: 'expired-pending' },
          firstFailedAt: expiredIso,
          updatedAt: nowIso,
        },
      },
    }),
    'utf8',
  );

  const ctx = createMockHarness();
  let failAll = true;
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (failAll) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'temporary outage' }));
      return;
    }
    delivered.push(body);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  let holdWait = true;
  ctx.setWaitHandler(async (_req, signal) => {
    while (holdWait && !signal.aborted) {
      await new Promise((r) => setTimeout(r, 20));
    }
    if (signal.aborted) throw signal.reason || new Error('aborted');
    return { reason: 'idle', state: { cursor: 0, pendingInput: [] }, output: { messages: [] } };
  });

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    logPath,
    settleMs: 15,
    pollSliceMs: 20,
    callbackTimeoutMs: 500,
    callbackRetryDelaysMs: [0],
    pendingDeliveryBackoffMs: [60000],
    pendingDeliveryMaxAgeMs: 10_000,
  });

  try {
    // Pruned invalid & expired entries at startup
    const prunedWatchers = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(prunedWatchers.sessions['bad-pending'], undefined);
    assert.equal(prunedWatchers.sessions['expired-pending'], undefined);

    const startRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Respond while pending_delivery',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'resp-pending-tok',
        conversationId: 'conv-resp-pending',
      },
    });
    const sid = startRes.json.sessionId;
    const agent = ctx.agents.get(sid);

    const qPromise = ctx.waterfall(
      'user-questions/request',
      { agent, questions: [{ id: 'q1', question: 'Confirm?', options: [{ label: 'Yes' }] }] },
      async () => {
        throw new Error('Unexpected fallback');
      },
    );

    const persistedPending = await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(watchersPath, 'utf8'));
      return parsed.sessions?.[sid]?.state === 'pending_delivery' ? parsed.sessions[sid] : null;
    });
    assert.ok(persistedPending);
    assert.equal(persistedPending.pendingPayload.event, 'input_required');

    // Notifier recovers and client submits /review/respond before retry runs
    failAll = false;
    const respondRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/respond', {
      sessionId: sid,
      interactionId: persistedPending.pendingPayload.interaction.interactionId,
      answers: [{ id: 'q1', selected: ['Yes'] }],
    });
    assert.equal(respondRes.status, 200);
    assert.deepEqual(await qPromise, { answers: [{ id: 'q1', selected: ['Yes'] }] });

    const watchingAgain = JSON.parse(readFileSync(watchersPath, 'utf8'));
    assert.equal(watchingAgain.sessions[sid].state, 'watching');
    assert.equal(watchingAgain.sessions[sid].pendingPayload, undefined);

    // Finish session -> only the new 'completed' event is delivered (old input_required was cancelled)
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Completed after respond.' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
    holdWait = false;
    ctx.setWaitHandler(null);

    const gotCompleted = await waitUntil(() => delivered.length === 1);
    assert.equal(gotCompleted, true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].event, 'completed');
    assert.equal(delivered[0].finalText, 'Completed after respond.');

    const logText = readFileSync(logPath, 'utf8');
    assert.match(logText, /Cancelled pending_delivery .*reason=Review responded/);
  } finally {
    holdWait = false;
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('active armed Goal blocks premature completion past activeJobsGraceMs and emits completed once after settlement', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-goal-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 60,
    pollSliceMs: 20,
    activeJobsGraceMs: 40,
    activeJobsUnfinishedGraceMs: 80,
  });

  try {
    // 1. Active armed Goal blocks premature completion even when agent is idle with an active job past grace periods
    const start1 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Goal mode review',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'goal-tok-1',
        conversationId: 'conv-goal-1',
      },
    });
    const sid1 = start1.json.sessionId;
    const agent1 = ctx.agents.get(sid1);

    ctx.setGoal(sid1, {
      id: 'goal-1',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 1,
      maxGoalRounds: 10,
    });
    ctx.setJobs(sid1, [{ id: 'job-goal-build', status: 'running', command: 'cargo test' }]);
    agent1.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Round 1 finished; waiting for next goal round.' }] } },
    });
    agent1.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(delivered.length, 0);

    // Explicit /review/wait times out with status: 'running', waitingOn: 'goal', and activeGoal details
    const waitGoal = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid1,
      afterSeq: start1.json.afterSeq,
      timeoutMs: 1000,
    });
    assert.equal(waitGoal.status, 200);
    assert.equal(waitGoal.json.status, 'running');
    assert.equal(waitGoal.json.waitingOn, 'goal');
    assert.deepEqual(waitGoal.json.activeGoal, {
      id: 'goal-1',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 1,
      maxGoalRounds: 10,
      drivable: true,
    });
    assert.equal(delivered.length, 0);

    // Complete goal and finish job -> emits 'completed' exactly ONCE
    ctx.setJobs(sid1, []);
    ctx.setGoal(sid1, {
      id: 'goal-1',
      phase: 'completed',
      activation: 'idle',
      roundsStarted: 2,
      maxGoalRounds: 10,
    });
    agent1.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'All rounds complete.\nstatus: clean' }] } },
    });
    agent1.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    assert.equal(await waitUntil(() => delivered.length === 1), true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].event, 'completed');
    assert.equal(delivered[0].finalText, 'All rounds complete.\nstatus: clean');

    // 2. Goal armed during settleSlice does NOT slip through as completed
    const delivered2StartIdx = delivered.length;
    const start2 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Arm during settle',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'goal-tok-1',
        conversationId: 'conv-goal-2',
      },
    });
    const sid2 = start2.json.sessionId;
    const agent2 = ctx.agents.get(sid2);
    agent2.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Round 1 before goal armed.' }] } },
    });
    agent2.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });
    await new Promise((r) => setTimeout(r, 20));
    ctx.setGoal(sid2, {
      id: 'goal-2',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 1,
      maxGoalRounds: 5,
    });

    await new Promise((r) => setTimeout(r, 130));
    assert.equal(delivered.length, delivered2StartIdx);

    ctx.setGoal(sid2, {
      id: 'goal-2',
      phase: 'completed',
      activation: 'idle',
      roundsStarted: 2,
      maxGoalRounds: 5,
    });
    agent2.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Final after settle guard.\nstatus: fixed_and_pushed' }] } },
    });
    agent2.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    assert.equal(await waitUntil(() => delivered.length === delivered2StartIdx + 1), true);
    assert.equal(delivered[delivered2StartIdx].event, 'completed');
    assert.equal(delivered[delivered2StartIdx].finalText, 'Final after settle guard.\nstatus: fixed_and_pushed');
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('goal_wait_for_job blocks premature completion until awaited job finishes and clears on user/message', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-goal-job-wait-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 15,
    pollSliceMs: 20,
    activeJobsGraceMs: 40,
    activeJobsUnfinishedGraceMs: 60,
  });

  try {
    const start1 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Wait for background job via goal_wait_for_job',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'job-wait-tok',
        conversationId: 'conv-job-wait-1',
      },
    });
    const sid1 = start1.json.sessionId;
    const agent1 = ctx.agents.get(sid1);

    ctx.setJobs(sid1, [{ id: 'job-awaited-1', status: 'running', command: 'pytest -q' }]);
    agent1.session.pushEvent({
      type: 'tool/call',
      data: {
        id: 'tc-gw-1',
        name: 'goal_wait_for_job',
        arguments: JSON.stringify({ job_id: 'job-awaited-1' }),
      },
    });
    // Even with a terminal status line, an active awaited job must block completion
    agent1.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Waiting on awaited job.\nstatus: clean' }] } },
    });
    agent1.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(delivered.length, 0);

    const msgs1 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid1,
      afterSeq: start1.json.afterSeq,
    });
    assert.equal(msgs1.status, 200);
    assert.deepEqual(msgs1.json.awaitedJobIds, ['job-awaited-1']);

    // Finish the awaited job -> push callback delivers 'completed'
    ctx.setJobs(sid1, []);
    assert.equal(await waitUntil(() => delivered.length === 1), true);
    assert.equal(delivered[0].event, 'completed');
    assert.equal(delivered[0].finalText, 'Waiting on awaited job.\nstatus: clean');

    // user/message clears awaitedJobIds so subsequent turns don't inherit stale job waits
    const start2 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Check user/message clears awaitedJobIds',
    });
    const sid2 = start2.json.sessionId;
    const agent2 = ctx.agents.get(sid2);
    agent2.session.pushEvent({
      type: 'tool/call',
      data: {
        id: 'tc-gw-2',
        name: 'goal_wait_for_job',
        arguments: JSON.stringify({ jobId: 'job-awaited-2' }),
      },
    });
    const beforeUser = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid2,
      afterSeq: start2.json.afterSeq,
    });
    assert.deepEqual(beforeUser.json.awaitedJobIds, ['job-awaited-2']);

    agent2.followup({
      id: 'u-interrupt',
      role: 'user',
      content: [{ type: 'text', text: 'Interrupt wait' }],
      source: { kind: 'user' },
    });
    ctx.setJobs(sid2, [{ id: 'job-awaited-2', status: 'running', command: 'sleep 30' }]);
    agent2.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Stopped on interrupt.\nstatus: blocked' }] } },
    });
    agent2.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const afterUser = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid2,
      afterSeq: start2.json.afterSeq,
    });
    assert.deepEqual(afterUser.json.awaitedJobIds, []);

    const waitAfterInterrupt = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
      sessionId: sid2,
      afterSeq: start2.json.afterSeq,
      timeoutMs: 2000,
    });
    assert.equal(waitAfterInterrupt.status, 200);
    assert.equal(waitAfterInterrupt.json.status, 'completed');
    assert.equal(waitAfterInterrupt.json.finalText, 'Stopped on interrupt.\nstatus: blocked');
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('intermediate narration without terminal status uses activeJobsUnfinishedGraceMs and resets on job activity', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-unfinished-grace-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 15,
    pollSliceMs: 20,
    activeJobsGraceMs: 40,
    activeJobsUnfinishedGraceMs: 220,
  });

  try {
    const start = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Intermediate narration with active job',
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'unfinished-tok',
        conversationId: 'conv-unfinished-1',
      },
    });
    const sid = start.json.sessionId;
    const agent = ctx.agents.get(sid);

    ctx.setJobs(sid, [
      { id: 'job-compile', status: 'running', command: 'npm run build', updatedAt: 100, outputLength: 10, bytes: 100 },
    ]);
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Started full build, inspecting logs next.' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    // Past short activeJobsGraceMs (40ms), still well under activeJobsUnfinishedGraceMs (220ms)
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(delivered.length, 0);

    // Fresh job output resets the unfinished idle clock
    ctx.setJobs(sid, [
      { id: 'job-compile', status: 'running', command: 'npm run build', updatedAt: 200, outputLength: 250, bytes: 2500 },
    ]);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(delivered.length, 0);

    // Once activeJobsUnfinishedGraceMs elapses with no further job activity, residual completion fires
    assert.equal(await waitUntil(() => delivered.length === 1, 2000), true);
    assert.equal(delivered[0].event, 'completed');
    assert.equal(delivered[0].finalText, 'Started full build, inspecting logs next.');
    assert.equal(delivered[0].activeJobs.length, 1);
    assert.ok(Array.isArray(delivered[0].warnings) && delivered[0].warnings[0].includes('background job'));
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('GET /health, POST /review/messages, and POST /review/watch report watcher/goal state and re-attach push callbacks', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-watch-reattach-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 15,
    pollSliceMs: 20,
    activeJobsGraceMs: 50,
    activeJobsUnfinishedGraceMs: 80,
  });

  try {
    const health = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.version, '0.5.4');
    assert.equal(health.json.hasGoals, true);
    assert.equal(health.json.supportsWatchReattach, true);

    // Start without callback (e.g. after AGY was manually stopped / disconnected)
    const start = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Detached review session',
    });
    assert.equal(start.status, 200);
    assert.equal(start.json.pushRegistered, false);
    const sid = start.json.sessionId;
    const agent = ctx.agents.get(sid);

    ctx.setGoal(sid, {
      id: 'goal-watch-1',
      phase: 'active',
      activation: 'armed',
      roundsStarted: 1,
      maxGoalRounds: 6,
    });
    ctx.setJobs(sid, [{ id: 'job-w1', status: 'running', command: 'npm test' }]);

    const msgsBefore = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid,
      afterSeq: start.json.afterSeq,
    });
    assert.equal(msgsBefore.status, 200);
    assert.equal(msgsBefore.json.agentRunning, false);
    assert.equal(msgsBefore.json.running, true);
    assert.equal(msgsBefore.json.activeGoal.drivable, true);
    assert.equal(msgsBefore.json.watcherActive, false);
    assert.equal(msgsBefore.json.watcherState, null);
    assert.equal(msgsBefore.json.hasCallback, false);
    assert.equal(msgsBefore.json.pendingDelivery, false);
    assert.equal(msgsBefore.json.activeJobs.length, 1);

    // Validation errors on /review/watch
    const watchNoSid = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {});
    assert.equal(watchNoSid.status, 400);

    const watchNoCb = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: sid,
    });
    assert.equal(watchNoCb.status, 400);

    const callback = {
      url: `http://127.0.0.1:${port}/dsh-event`,
      token: 'watch-tok-1',
      conversationId: 'conv-watch-1',
      repoPath: repo,
    };

    const watchMissing = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: 'non-existent-session',
      callback,
    });
    assert.equal(watchMissing.status, 404);

    // Re-attach watcher to running goal session
    const watchAttach = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: sid,
      afterSeq: start.json.afterSeq,
      callback,
    });
    assert.equal(watchAttach.status, 200);
    assert.equal(watchAttach.json.ok, true);
    assert.equal(watchAttach.json.alreadyWatching, false);
    assert.equal(watchAttach.json.pushRegistered, true);
    assert.equal(watchAttach.json.watcherActive, true);
    assert.equal(watchAttach.json.afterSeq, start.json.afterSeq);
    assert.equal(watchAttach.json.activeGoal.drivable, true);
    assert.equal(watchAttach.json.activeJobs.length, 1);
    assert.equal(watchAttach.json.cursor, agent.session.seq - 1);

    const msgsAfter = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid,
      afterSeq: start.json.afterSeq,
    });
    assert.equal(msgsAfter.status, 200);
    assert.equal(msgsAfter.json.watcherActive, true);
    assert.equal(msgsAfter.json.watcherState, 'watching');
    assert.equal(msgsAfter.json.hasCallback, true);
    assert.equal(msgsAfter.json.running, true);

    // Calling /review/watch again without force reuses existing watcher & stored callback
    const watchIdempotent = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: sid,
    });
    assert.equal(watchIdempotent.status, 200);
    assert.equal(watchIdempotent.json.alreadyWatching, true);
    assert.equal(watchIdempotent.json.pushRegistered, true);
    assert.equal(watchIdempotent.json.watcherActive, true);

    // Calling /review/watch with force: true and omitted afterSeq replaces watcher from current cursor
    const watchForced = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: sid,
      force: true,
    });
    assert.equal(watchForced.status, 200);
    assert.equal(watchForced.json.alreadyWatching, false);
    assert.equal(watchForced.json.pushRegistered, true);
    assert.equal(watchForced.json.watcherActive, true);
    assert.equal(watchForced.json.afterSeq, agent.session.seq - 1);

    // Complete goal and job after re-attach -> callback receives 'completed'
    ctx.setJobs(sid, []);
    ctx.setGoal(sid, {
      id: 'goal-watch-1',
      phase: 'completed',
      activation: 'idle',
      roundsStarted: 2,
      maxGoalRounds: 6,
    });
    agent.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Re-attached watcher completed.\nstatus: clean' }] } },
    });
    agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    assert.equal(await waitUntil(() => delivered.length === 1), true);
    assert.equal(delivered[0].event, 'completed');
    assert.equal(delivered[0].sessionId, sid);
    assert.equal(delivered[0].conversationId, 'conv-watch-1');
    assert.equal(delivered[0].finalText, 'Re-attached watcher completed.\nstatus: clean');
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('mid-turn /review/watch preserves goal_wait_for_job, user/message clears stale finalText/turnEndReason, and markdown status keys match short grace', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-regressions-'));
  const repo = join(tempRoot, 'repo');
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');
  mkdirSync(repo, { recursive: true });

  const ctx = createMockHarness();
  const delivered = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 15,
    pollSliceMs: 20,
    activeJobsGraceMs: 40,
    activeJobsUnfinishedGraceMs: 80,
  });

  try {
    // 1. Mid-turn /review/watch after goal_wait_for_job + turn/end still blocks until awaited job settles
    const start1 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Mid-turn watch after goal_wait_for_job',
    });
    const sid1 = start1.json.sessionId;
    const agent1 = ctx.agents.get(sid1);

    ctx.setJobs(sid1, [{ id: 'job-midturn-1', status: 'running', command: 'cargo test' }]);
    agent1.session.pushEvent({
      type: 'tool/call',
      data: {
        id: 'tc-mid-1',
        name: 'goal_wait_for_job',
        arguments: JSON.stringify({ job_id: 'job-midturn-1' }),
      },
    });
    agent1.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Waiting on build.\n- `status`: `clean`' }] } },
    });
    agent1.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    const midCursor = agent1.session.seq - 1;
    const msgsMid = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid1,
      afterSeq: midCursor,
    });
    assert.equal(msgsMid.status, 200);
    assert.deepEqual(msgsMid.json.awaitedJobIds, ['job-midturn-1']);
    assert.equal(msgsMid.json.finalText, '');

    // Re-attach WITHOUT explicit afterSeq (defaults to cursor after goal_wait_for_job + turn/end)
    const watchMid = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: sid1,
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'midturn-tok',
        conversationId: 'conv-midturn-1',
      },
    });
    assert.equal(watchMid.status, 200);
    assert.equal(watchMid.json.afterSeq, midCursor);

    // Even if another assistant message + turn/end arrives after watchAfterSeq, active awaited job still blocks
    agent1.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Still awaiting job.\n- `status`: `clean`' }] } },
    });
    agent1.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    await new Promise((r) => setTimeout(r, 140));
    assert.equal(delivered.length, 0);

    ctx.setJobs(sid1, []);
    assert.equal(await waitUntil(() => delivered.length === 1), true);
    assert.equal(delivered[0].event, 'completed');
    assert.equal(delivered[0].finalText, 'Still awaiting job.\n- `status`: `clean`');

    // 2. New user/message resets finalText and turnEndReason from an earlier round in the same afterSeq span
    const start2 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
      cwd: repo,
      prompt: 'Multi-round review',
    });
    const sid2 = start2.json.sessionId;
    const agent2 = ctx.agents.get(sid2);
    agent2.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Round 1 done.\n- `status`: `clean`' }] } },
    });
    agent2.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    // Round 2 starts via user/message and kicks off a background job before any new assistant output
    agent2.followup({
      id: 'u-round2',
      role: 'user',
      content: [{ type: 'text', text: 'Round 2 verification' }],
      source: { kind: 'user' },
    });
    ctx.setJobs(sid2, [{ id: 'job-r2', status: 'running', command: 'npm test' }]);

    const msgsR2 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/messages', {
      sessionId: sid2,
      afterSeq: start2.json.afterSeq,
    });
    assert.equal(msgsR2.status, 200);
    assert.equal(msgsR2.json.finalText, '');
    assert.equal(msgsR2.json.turnEndReason, null);

    const watchR2 = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/watch', {
      sessionId: sid2,
      afterSeq: start2.json.afterSeq,
      callback: {
        url: `http://127.0.0.1:${port}/dsh-event`,
        token: 'r2-tok',
        conversationId: 'conv-r2',
      },
    });
    assert.equal(watchR2.status, 200);

    await new Promise((r) => setTimeout(r, 140));
    assert.equal(delivered.length, 1);

    ctx.setJobs(sid2, []);
    agent2.session.pushEvent({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Round 2 complete.\n**status**: fixed_and_pushed' }] } },
    });
    agent2.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

    assert.equal(await waitUntil(() => delivered.length === 2), true);
    assert.equal(delivered[1].event, 'completed');
    assert.equal(delivered[1].finalText, 'Round 2 complete.\n**status**: fixed_and_pushed');
  } finally {
    await bridge.close();
    await new Promise((r) => srv.close(r));
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('hasTerminalReviewStatus matches backticked and bold status keys so residual jobs use short activeJobsGraceMs', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'antigravity-dsh-status-md-'));
  const repo = join(tempRoot, 'repo');
  mkdirSync(repo, { recursive: true });
  const endpointPath = join(tempRoot, 'state', 'endpoint.json');
  const watchersPath = join(tempRoot, 'state', 'watchers.json');

  const ctx = createMockHarness();
  const bridge = await createBridgeServer(ctx, {
    endpointPath,
    watchersPath,
    settleMs: 15,
    pollSliceMs: 15,
    activeJobsGraceMs: 40,
    activeJobsUnfinishedGraceMs: 5000,
  });

  try {
    for (const statusLine of [
      '- `status`: `clean`',
      '**status**: fixed_and_pushed',
      '- **状态**：`blocked`',
    ]) {
      const start = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/start', {
        cwd: repo,
        prompt: `Test markdown status ${statusLine}`,
      });
      const sid = start.json.sessionId;
      const agent = ctx.agents.get(sid);
      ctx.setJobs(sid, [{ id: `srv-${sid}`, status: 'running', command: 'npm run dev' }]);
      agent.session.pushEvent({
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `Summary\n${statusLine}` }] } },
      });
      agent.session.pushEvent({ type: 'turn/end', data: { reason: 'completed' } });

      const waitRes = await reqJson(bridge.endpoint.url, bridge.endpoint.token, 'POST', '/review/wait', {
        sessionId: sid,
        afterSeq: start.json.afterSeq,
        timeoutMs: 1200,
      });
      assert.equal(waitRes.status, 200);
      assert.equal(waitRes.json.status, 'completed', `Expected short grace completion for: ${statusLine}`);
      assert.equal(waitRes.json.activeJobs.length, 1);
    }
  } finally {
    await bridge.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

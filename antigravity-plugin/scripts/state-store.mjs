import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const VALID_REUSE_POLICIES = ['per_task', 'per_branch', 'always_new'];

export const DEFAULT_SETTINGS = Object.freeze({
  preset: '',
  provider: '',
  model: '',
  reasoningEffort: '',
  permissionPreset: 'danger-full-access',
  autoMergePush: true,
  autoLaunch: true,
  sessionReusePolicy: 'per_task',
});

export function getDataDir() {
  return process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'config', 'plugin-data', 'dsh-code-review');
}

export function getEndpointPath() {
  if (process.env.DSH_ANTIGRAVITY_ENDPOINT) return process.env.DSH_ANTIGRAVITY_ENDPOINT;
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(dshHome, 'state', 'antigravity-bridge', 'endpoint.json');
}

export function getSidecarEndpointPath() {
  if (process.env.DSH_SIDECAR_ENDPOINT) return process.env.DSH_SIDECAR_ENDPOINT;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'dsh-code-review', 'sidecar-endpoint.json');
}

export async function probeSidecarHealth(endpointPath = getSidecarEndpointPath()) {
  const endpoint = readJsonFile(endpointPath, null);
  if (!endpoint || typeof endpoint.url !== 'string' || typeof endpoint.token !== 'string' || !endpoint.url || !endpoint.token) {
    return { ok: false, reason: 'sidecar_endpoint_missing', endpointPath };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('Sidecar health check timed out')), 1500);
  timer.unref?.();
  try {
    const res = await fetch(`${endpoint.url}/health`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${endpoint.token}` },
      signal: ac.signal,
    });
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}`, endpoint };
    }
    const health = await res.json();
    if (!health?.ok) {
      return { ok: false, reason: 'sidecar_unhealthy', endpoint, health };
    }
    if (!health?.hasLsAddress) {
      return { ok: false, reason: 'sidecar_missing_ls_address', endpoint, health };
    }
    return { ok: true, endpoint, health, reason: 'ok' };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      endpoint,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function normalizePathKey(targetPath) {
  const abs = resolve(targetPath);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    real = abs;
  }
  const slash = real.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slash.toLowerCase() : slash;
}

function tryGit(cwd, args) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    };
  } catch (error) {
    return {
      ok: false,
      stdout: error?.stdout ? String(error.stdout) : '',
      stderr: error?.stderr ? String(error.stderr) : String(error?.message || error),
    };
  }
}

export function resolveDirForPath(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  let current = resolve(inputPath);
  for (let i = 0; i < 8; i += 1) {
    try {
      const st = statSync(current);
      if (st.isDirectory()) return current;
      return dirname(current);
    } catch {
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

export function inspectGitRepo(dirOrFilePath) {
  const startDir = resolveDirForPath(dirOrFilePath);
  if (!startDir) return { isGit: false, reason: `Path does not exist: ${dirOrFilePath}` };

  const top = tryGit(startDir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return { isGit: false, reason: 'Not inside a Git repository' };

  const repoRoot = resolve(top.stdout.trim());
  const repoKey = normalizePathKey(repoRoot);

  const branchRes = tryGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : 'HEAD';

  const headRes = tryGit(repoRoot, ['rev-parse', 'HEAD']);
  const head = headRes.ok ? headRes.stdout.trim() : 'UNBORN';

  const statusRes = tryGit(repoRoot, ['status', '--porcelain']);
  const statusPorcelain = statusRes.ok ? statusRes.stdout.replace(/\r\n/g, '\n') : '';
  const dirty = statusPorcelain.trim().length > 0;

  let baseBranch = null;
  const originHead = tryGit(repoRoot, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
  if (originHead.ok) {
    const ref = originHead.stdout.trim();
    const prefix = 'refs/remotes/origin/';
    if (ref.startsWith(prefix)) baseBranch = ref.slice(prefix.length);
  }
  if (!baseBranch) {
    for (const candidate of ['main', 'master']) {
      if (
        tryGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${candidate}`]).ok ||
        tryGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]).ok
      ) {
        baseBranch = candidate;
        break;
      }
    }
  }
  if (!baseBranch) baseBranch = branch && branch !== 'HEAD' ? branch : 'main';

  const logRes = tryGit(repoRoot, ['log', '-1', '--format=%H %s']);
  const lastCommit = logRes.ok ? logRes.stdout.trim() : null;

  return {
    isGit: true,
    repoRoot,
    repoKey,
    branch,
    head,
    dirty,
    statusPorcelain,
    baseBranch,
    lastCommit,
  };
}

function readJsonFile(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${randomBytes(5).toString('hex')}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmpFile, filePath);
}

// ── Settings store ──────────────────────────────────────────────────────────

export function settingsFilePath(dataDir = getDataDir()) {
  return join(dataDir, 'settings.json');
}

function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const str = (key) => {
    if (raw[key] === undefined) return base[key];
    return typeof raw[key] === 'string' ? raw[key].trim() : base[key];
  };
  const bool = (key) => {
    if (raw[key] === undefined) return base[key];
    return typeof raw[key] === 'boolean' ? raw[key] : base[key];
  };
  const policy =
    typeof raw.sessionReusePolicy === 'string' && VALID_REUSE_POLICIES.includes(raw.sessionReusePolicy.trim())
      ? raw.sessionReusePolicy.trim()
      : base.sessionReusePolicy;

  const provider = str('provider');
  const model = str('model');

  return {
    preset: str('preset'),
    provider: provider && model ? provider : '',
    model: provider && model ? model : '',
    reasoningEffort: str('reasoningEffort'),
    permissionPreset: str('permissionPreset') || 'danger-full-access',
    autoMergePush: bool('autoMergePush'),
    autoLaunch: bool('autoLaunch'),
    sessionReusePolicy: policy,
  };
}

export function loadSettings(dataDir = getDataDir()) {
  const stored = readJsonFile(settingsFilePath(dataDir), {});
  return sanitizeSettings(stored, DEFAULT_SETTINGS);
}

export function saveSettings(partial = {}, dataDir = getDataDir()) {
  const current = loadSettings(dataDir);
  const next = sanitizeSettings(partial, current);
  writeJsonAtomic(settingsFilePath(dataDir), {
    ...next,
    updatedAt: new Date().toISOString(),
  });
  return next;
}

// ── Session scoping store ───────────────────────────────────────────────────

export function sessionsFilePath(dataDir = getDataDir()) {
  return join(dataDir, 'sessions.json');
}

export function loadSessions(dataDir = getDataDir()) {
  const raw = readJsonFile(sessionsFilePath(dataDir), {});
  return {
    byConvRepoBranch: raw.byConvRepoBranch && typeof raw.byConvRepoBranch === 'object' ? raw.byConvRepoBranch : {},
    byRepoBranch: raw.byRepoBranch && typeof raw.byRepoBranch === 'object' ? raw.byRepoBranch : {},
    bySessionId: raw.bySessionId && typeof raw.bySessionId === 'object' ? raw.bySessionId : {},
  };
}

export function saveSessions(data, dataDir = getDataDir()) {
  writeJsonAtomic(sessionsFilePath(dataDir), data);
}

/**
 * Resolve stored DSH session ID according to sessionReusePolicy:
 * - always_new: never reuse automatically
 * - per_task (default): reuse ONLY when both conversationId and branch match the exact same task
 * - per_branch: check exact task key first, then fall back to repo+branch
 */
export function resolveStoredSessionId({ conversationId, repoKey, branch, policy = 'per_task' }, dataDir = getDataDir()) {
  if (policy === 'always_new') return null;
  if (!repoKey || !branch) return null;

  const store = loadSessions(dataDir);
  if (conversationId) {
    const taskKey = `${conversationId}|${repoKey}|${branch}`;
    const exact = store.byConvRepoBranch[taskKey]?.sessionId;
    if (exact) return exact;
  }

  if (policy === 'per_branch') {
    const branchKey = `${repoKey}|${branch}`;
    return store.byRepoBranch[branchKey]?.sessionId ?? null;
  }

  return null;
}

export function recordSessionMapping(
  { conversationId, repoKey, repoRoot, branch, sessionId, taskSummary },
  dataDir = getDataDir(),
) {
  const store = loadSessions(dataDir);
  const now = new Date().toISOString();
  const safeBranch = branch || 'HEAD';
  const entry = {
    sessionId,
    repoKey,
    repoRoot,
    branch: safeBranch,
    conversationId: conversationId || null,
    taskSummary: typeof taskSummary === 'string' ? taskSummary.slice(0, 140) : null,
    updatedAt: now,
  };

  store.bySessionId[sessionId] = entry;
  store.byRepoBranch[`${repoKey}|${safeBranch}`] = entry;
  if (conversationId) {
    store.byConvRepoBranch[`${conversationId}|${repoKey}|${safeBranch}`] = entry;
  }
  saveSessions(store, dataDir);
  return entry;
}

export function lookupSessionMeta(sessionId, dataDir = getDataDir()) {
  const store = loadSessions(dataDir);
  return store.bySessionId?.[sessionId] ?? null;
}

export function listSessionMappings(dataDir = getDataDir()) {
  const store = loadSessions(dataDir);
  return Object.values(store.bySessionId).sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
  );
}

export function clearSessionMappings({ sessionId, all = false } = {}, dataDir = getDataDir()) {
  if (all) {
    const empty = { byConvRepoBranch: {}, byRepoBranch: {}, bySessionId: {} };
    saveSessions(empty, dataDir);
    return [];
  }
  if (!sessionId) return listSessionMappings(dataDir);

  const store = loadSessions(dataDir);
  delete store.bySessionId[sessionId];
  for (const [k, v] of Object.entries(store.byConvRepoBranch)) {
    if (v?.sessionId === sessionId) delete store.byConvRepoBranch[k];
  }
  for (const [k, v] of Object.entries(store.byRepoBranch)) {
    if (v?.sessionId === sessionId) delete store.byRepoBranch[k];
  }
  saveSessions(store, dataDir);
  return listSessionMappings(dataDir);
}

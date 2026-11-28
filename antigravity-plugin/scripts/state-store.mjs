import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function getDataDir() {
  return process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'config', 'plugin-data', 'dsh-code-review');
}

export function getEndpointPath() {
  if (process.env.DSH_ANTIGRAVITY_ENDPOINT) return process.env.DSH_ANTIGRAVITY_ENDPOINT;
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(dshHome, 'state', 'antigravity-bridge', 'endpoint.json');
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

export function sessionsFilePath(dataDir = getDataDir()) {
  return join(dataDir, 'sessions.json');
}

export function loadSessions(dataDir = getDataDir()) {
  return readJsonFile(sessionsFilePath(dataDir), { byConvRepo: {}, byRepo: {}, bySessionId: {} });
}

export function saveSessions(data, dataDir = getDataDir()) {
  writeJsonAtomic(sessionsFilePath(dataDir), data);
}

export function resolveStoredSessionId({ conversationId, repoKey }, dataDir = getDataDir()) {
  const store = loadSessions(dataDir);
  if (conversationId) {
    const convKey = `${conversationId}|${repoKey}`;
    if (store.byConvRepo?.[convKey]?.sessionId) return store.byConvRepo[convKey].sessionId;
  }
  return store.byRepo?.[repoKey]?.sessionId ?? null;
}

export function recordSessionMapping({ conversationId, repoKey, repoRoot, branch, sessionId }, dataDir = getDataDir()) {
  const store = loadSessions(dataDir);
  const now = new Date().toISOString();
  const entry = { sessionId, repoKey, repoRoot, branch: branch || null, updatedAt: now };
  store.byRepo = store.byRepo || {};
  store.byConvRepo = store.byConvRepo || {};
  store.bySessionId = store.bySessionId || {};
  store.byRepo[repoKey] = entry;
  if (conversationId) {
    store.byConvRepo[`${conversationId}|${repoKey}`] = entry;
  }
  store.bySessionId[sessionId] = entry;
  saveSessions(store, dataDir);
  return entry;
}

export function lookupSessionMeta(sessionId, dataDir = getDataDir()) {
  const store = loadSessions(dataDir);
  return store.bySessionId?.[sessionId] ?? null;
}

import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { getEndpointPath } from './state-store.mjs';

const EXE_NAME = 'DeepSeek Harness.exe';

function exeFromDshCmd(dshCmdPath) {
  return resolve(dshCmdPath, '..', '..', '..', '..', '..', EXE_NAME);
}

function parseCallTargetFromCmd(content) {
  const match = content.match(/call\s+"([^"]+)"/i);
  if (!match) return null;
  return match[1].replace(/\//g, '\\');
}

function queryUninstallRegistryWin32(execFileSyncFn) {
  const psScript = [
    "$paths = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "$hit = Get-ItemProperty $paths -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match 'DeepSeek Harness' -or $_.UninstallString -match 'DeepSeek Harness' } | Select-Object -First 1 InstallLocation, DisplayIcon;",
    'if ($hit) { $hit | ConvertTo-Json -Compress }',
  ].join(' ');
  try {
    const out = execFileSyncFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 4000 },
    ).trim();
    if (!out) return null;
    const parsed = JSON.parse(out);
    const candidates = [];
    if (typeof parsed.InstallLocation === 'string' && parsed.InstallLocation.trim()) {
      candidates.push(join(parsed.InstallLocation.trim(), EXE_NAME));
    }
    if (typeof parsed.DisplayIcon === 'string' && parsed.DisplayIcon.trim()) {
      candidates.push(parsed.DisplayIcon.trim().replace(/,\d+$/, '').replace(/^"|"$/g, ''));
    }
    return candidates;
  } catch {
    return null;
  }
}

/**
 * Automatically locate DeepSeek Harness Desktop executable on this machine.
 */
export function discoverDshExecutable(options = {}) {
  const env = options.env || process.env;
  const existsSyncFn = options.existsSyncFn || existsSync;
  const readFileSyncFn = options.readFileSyncFn || readFileSync;
  const execFileSyncFn = options.execFileSyncFn || execFileSync;
  const platform = options.platform || process.platform;
  const pathDelimiter = options.pathDelimiter || delimiter;

  const envExe = env.DSH_DESKTOP_EXE?.trim();
  if (envExe && existsSyncFn(envExe)) {
    return { exePath: resolve(envExe), source: 'env:DSH_DESKTOP_EXE' };
  }

  if (platform === 'darwin') {
    const macApp = '/Applications/DeepSeek Harness.app';
    if (existsSyncFn(macApp)) return { exePath: macApp, source: 'macos-applications' };
    return null;
  }

  if (platform === 'linux') {
    for (const candidate of ['/usr/bin/deepseek-harness', '/opt/DeepSeek Harness/deepseek-harness']) {
      if (existsSyncFn(candidate)) return { exePath: candidate, source: 'linux-bin' };
    }
    return null;
  }

  const pathEntries = (env.PATH || env.Path || '').split(pathDelimiter).map((s) => s.trim()).filter(Boolean);
  for (const dir of pathEntries) {
    const cmdCandidate = join(dir, 'dsh.cmd');
    if (!existsSyncFn(cmdCandidate)) continue;
    const exeCandidate = exeFromDshCmd(cmdCandidate);
    if (existsSyncFn(exeCandidate)) {
      return { exePath: exeCandidate, source: 'PATH:dsh.cmd' };
    }
  }

  const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const shimCmd = join(localAppData, 'deepseek-harness', 'bin', 'dsh.cmd');
  if (existsSyncFn(shimCmd)) {
    try {
      const content = readFileSyncFn(shimCmd, 'utf8');
      const targetCmd = parseCallTargetFromCmd(content);
      if (targetCmd) {
        const exeCandidate = exeFromDshCmd(targetCmd);
        if (existsSyncFn(exeCandidate)) {
          return { exePath: exeCandidate, source: 'localappdata-shim' };
        }
      }
    } catch {
      /* ignore unreadable shim */
    }
  }

  const regCandidates = queryUninstallRegistryWin32(execFileSyncFn);
  if (Array.isArray(regCandidates)) {
    for (const candidate of regCandidates) {
      if (candidate && existsSyncFn(candidate)) {
        return { exePath: resolve(candidate), source: 'registry:uninstall' };
      }
    }
  }

  const fallbacks = [
    join(localAppData, 'Programs', 'DeepSeek Harness', EXE_NAME),
    join('C:\\Program Files\\dsh', EXE_NAME),
    join('D:\\Program Files\\dsh', EXE_NAME),
    join('E:\\Program Files\\dsh', EXE_NAME),
  ];
  for (const candidate of fallbacks) {
    if (existsSyncFn(candidate)) {
      return { exePath: resolve(candidate), source: 'fallback-dir' };
    }
  }

  return null;
}

export function readEndpointFile(endpointFile = getEndpointPath(), readFileSyncFn = readFileSync, existsSyncFn = existsSync) {
  if (!existsSyncFn(endpointFile)) return null;
  try {
    const parsed = JSON.parse(readFileSyncFn(endpointFile, 'utf8'));
    if (parsed && typeof parsed.url === 'string' && parsed.url && typeof parsed.token === 'string' && parsed.token) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export async function probeBridgeHealth(endpoint, timeoutMs = 2500) {
  if (!endpoint?.url || !endpoint?.token) return { ok: false, error: 'Missing endpoint URL or token' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('Health probe timeout')), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${endpoint.url}/health`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${endpoint.token}` },
      signal: ac.signal,
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const health = await res.json();
    if (health?.ok !== true) return { ok: false, error: 'Bridge returned ok !== true' };
    return { ok: true, health };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

function defaultSpawnLaunch(exePath, spawnFn = spawn, platform = process.platform) {
  return new Promise((resolveLaunch, rejectLaunch) => {
    let settled = false;
    let child;
    try {
      if (platform === 'darwin' && exePath.endsWith('.app')) {
        child = spawnFn('open', ['-a', exePath, '-g'], { detached: true, stdio: 'ignore' });
      } else {
        child = spawnFn(exePath, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
      }
    } catch (error) {
      rejectLaunch(error);
      return;
    }

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref?.();
      resolveLaunch({ launched: true, method: 'spawn', exePath });
    }, 350);
    timer.unref?.();

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectLaunch(error);
    });
  });
}

function defaultShellLaunchWin32(exePath, execFileFn = execFile) {
  const escaped = exePath.replace(/'/g, "''");
  const cmd = `Start-Process -FilePath '${escaped}' -WindowStyle Minimized`;
  return new Promise((resolveShell, rejectShell) => {
    execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
      (error, _stdout, stderr) => {
        if (error) {
          const msg = (stderr && String(stderr).trim()) || error.message;
          rejectShell(new Error(`Shell 启动 DeepSeek Harness 失败（可能取消了 UAC 授权）: ${msg}`));
          return;
        }
        resolveShell({ launched: true, method: 'shell-elevated', exePath });
      },
    );
  });
}

export async function launchDshExecutable(exePath, options = {}) {
  const platform = options.platform || process.platform;
  const spawnFn = options.spawnFn || spawn;
  const execFileFn = options.execFileFn || execFile;

  try {
    return await defaultSpawnLaunch(exePath, spawnFn, platform);
  } catch (error) {
    const code = error?.code || '';
    const needsElevation =
      platform === 'win32' &&
      (code === 'EACCES' || code === 'EINVAL' || /elevation|740|提升/i.test(String(error?.message)));
    if (!needsElevation) throw error;
    return await defaultShellLaunchWin32(exePath, execFileFn);
  }
}

function sleep(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

let pendingOnlinePromise = null;

export async function ensureBridgeOnline(options = {}) {
  const endpointFile = options.endpointFile || getEndpointPath();
  const autoLaunch = options.autoLaunch !== false;
  const waitTimeoutMs = options.waitTimeoutMs ?? 45000;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const discoverFn = options.discoverFn || discoverDshExecutable;
  const launchFn = options.launchFn || launchDshExecutable;
  const probeFn = options.probeFn || probeBridgeHealth;
  const readEndpointFn = options.readEndpointFn || ((file) => readEndpointFile(file));

  const currentEndpoint = readEndpointFn(endpointFile);
  if (currentEndpoint) {
    const check = await probeFn(currentEndpoint);
    if (check.ok) {
      return { endpoint: currentEndpoint, health: check.health, launched: false };
    }
  }

  if (!autoLaunch) {
    const discovered = discoverFn();
    const hint = discovered ? `已自动检测到安装路径: ${discovered.exePath}。` : '未检测到 DeepSeek Harness 安装路径。';
    throw new Error(
      `DeepSeek Harness Desktop 桥接服务未运行 (${endpointFile})。${hint}请启动 DeepSeek Harness Desktop（或传入 autoLaunch: true 自动拉起）。`,
    );
  }

  const useSingleFlight = !options.discoverFn && !options.launchFn && !options.probeFn && !options.readEndpointFn;
  if (useSingleFlight && pendingOnlinePromise) {
    return await pendingOnlinePromise;
  }

  const work = (async () => {
    const recheckEndpoint = readEndpointFn(endpointFile);
    if (recheckEndpoint) {
      const check = await probeFn(recheckEndpoint);
      if (check.ok) {
        return { endpoint: recheckEndpoint, health: check.health, launched: false };
      }
    }

    const discovered = discoverFn();
    if (!discovered?.exePath) {
      throw new Error(
        'DeepSeek Harness Desktop 未运行，且未能自动找到可执行文件位置。请手动启动 DeepSeek Harness Desktop，或设置环境变量 DSH_DESKTOP_EXE 指向可执行文件。',
      );
    }

    const launchRes = await launchFn(discovered.exePath);
    const deadline = Date.now() + waitTimeoutMs;

    while (Date.now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(50, deadline - Date.now())));
      const ep = readEndpointFn(endpointFile);
      if (!ep) continue;
      const check = await probeFn(ep);
      if (check.ok) {
        return {
          endpoint: ep,
          health: check.health,
          launched: true,
          launchMethod: launchRes.method,
          exePath: discovered.exePath,
          discoverySource: discovered.source,
        };
      }
    }

    throw new Error(
      `已尝试通过 ${launchRes.method} 拉起 DeepSeek Harness (${discovered.exePath})，但 ${Math.round(waitTimeoutMs / 1000)} 秒内桥接服务 (${endpointFile}) 未就绪。请确认是否已通过 UAC 弹窗以及 Desktop profile 已加载 antigravity-dsh-bridge。`,
    );
  })();

  if (!useSingleFlight) {
    return await work;
  }

  pendingOnlinePromise = work;
  try {
    return await work;
  } finally {
    pendingOnlinePromise = null;
  }
}

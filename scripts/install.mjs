import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DSH_PLUGIN_NAME = 'antigravity-dsh-bridge';
const AGY_PLUGIN_NAME = 'dsh-code-review';
const AGY_SIDECAR_KEY = 'dsh-code-review/notifier';

export function parseArgs(argv) {
  const agyPluginsDir = join(homedir(), '.gemini', 'config', 'plugins');
  const opts = {
    dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
    dshProfile: 'desktop',
    agyPluginsDir,
    agyConfig: undefined,
    preset: undefined,
    provider: undefined,
    model: undefined,
    reasoning: undefined,
    dshOnly: false,
    agyOnly: false,
    uninstall: false,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--dsh-home') opts.dshHome = resolve(next());
    else if (arg === '--dsh-profile') opts.dshProfile = next();
    else if (arg === '--agy-plugins-dir') opts.agyPluginsDir = resolve(next());
    else if (arg === '--agy-config') opts.agyConfig = resolve(next());
    else if (arg === '--preset') opts.preset = next();
    else if (arg === '--provider') opts.provider = next();
    else if (arg === '--model') opts.model = next();
    else if (arg === '--reasoning') opts.reasoning = next();
    else if (arg === '--dsh-only') opts.dshOnly = true;
    else if (arg === '--agy-only') opts.agyOnly = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.agyConfig) {
    opts.agyConfig = join(dirname(opts.agyPluginsDir), 'config.json');
  }
  return opts;
}

function linkOrCopyDir(targetDir, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    const st = lstatSync(linkPath);
    if (st) rmSync(linkPath, { recursive: true, force: true });
  } catch {
    /* path does not exist */
  }

  if (process.platform === 'win32') {
    try {
      execFileSync('cmd', ['/c', 'mklink', '/J', linkPath, targetDir], { stdio: 'pipe', windowsHide: true });
      return 'junction';
    } catch {
      cpSync(targetDir, linkPath, { recursive: true });
      return 'copy';
    }
  }

  try {
    symlinkSync(targetDir, linkPath, 'dir');
    return 'symlink';
  } catch {
    cpSync(targetDir, linkPath, { recursive: true });
    return 'copy';
  }
}

export function installDshSide(opts) {
  const profileDir = join(opts.dshHome, 'profiles', opts.dshProfile);
  const pkgPath = join(profileDir, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error(`DSH profile package.json not found: ${pkgPath}`);
  }

  const localPluginDir = join(profileDir, 'local-plugins', DSH_PLUGIN_NAME);
  const nodeModulesDir = join(profileDir, 'node_modules', DSH_PLUGIN_NAME);
  const backupPath = `${pkgPath}.bak-before-${DSH_PLUGIN_NAME}`;

  if (opts.dryRun) {
    return { skipped: false, dryRun: true, profileDir, localPluginDir, nodeModulesDir };
  }

  rmSync(localPluginDir, { recursive: true, force: true });
  mkdirSync(localPluginDir, { recursive: true });
  for (const rel of ['index.mjs', 'cordis.patch.yml', 'package.json', 'LICENSE']) {
    const src = join(REPO_ROOT, rel);
    if (existsSync(src)) copyFileSync(src, join(localPluginDir, rel));
  }
  if (existsSync(join(REPO_ROOT, 'locale'))) {
    cpSync(join(REPO_ROOT, 'locale'), join(localPluginDir, 'locale'), { recursive: true });
  }

  const linkMethod = linkOrCopyDir(localPluginDir, nodeModulesDir);

  if (!existsSync(backupPath)) {
    copyFileSync(pkgPath, backupPath);
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.dependencies = pkg.dependencies || {};
  pkg.dependencies[DSH_PLUGIN_NAME] = `link:./local-plugins/${DSH_PLUGIN_NAME}`;
  pkg.dependencies = Object.fromEntries(Object.entries(pkg.dependencies).sort(([a], [b]) => a.localeCompare(b)));
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  if (!pkg.dsh.profile.bundles.includes(DSH_PLUGIN_NAME)) {
    pkg.dsh.profile.bundles.push(DSH_PLUGIN_NAME);
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  return { installed: true, profileDir, localPluginDir, nodeModulesDir, linkMethod, backupPath };
}

export function uninstallDshSide(opts) {
  const profileDir = join(opts.dshHome, 'profiles', opts.dshProfile);
  const pkgPath = join(profileDir, 'package.json');
  const localPluginDir = join(profileDir, 'local-plugins', DSH_PLUGIN_NAME);
  const nodeModulesDir = join(profileDir, 'node_modules', DSH_PLUGIN_NAME);

  if (opts.dryRun) return { dryRun: true, profileDir };

  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.dependencies) delete pkg.dependencies[DSH_PLUGIN_NAME];
    if (Array.isArray(pkg.dsh?.profile?.bundles)) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== DSH_PLUGIN_NAME);
    }
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }
  rmSync(nodeModulesDir, { recursive: true, force: true });
  rmSync(localPluginDir, { recursive: true, force: true });
  return { uninstalled: true, profileDir };
}

function updateAgySidecarConfig(configPath, enable) {
  if (!configPath) return { updated: false, reason: 'no_config_path' };
  const parentDir = dirname(configPath);
  if (!existsSync(configPath) && !existsSync(parentDir)) {
    return { updated: false, reason: 'config_dir_missing', configPath };
  }
  let cfg = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf8');
    if (raw.trim()) {
      cfg = JSON.parse(raw);
    }
  }
  cfg.sidecars = cfg.sidecars && typeof cfg.sidecars === 'object' ? cfg.sidecars : {};
  if (enable) {
    const prev = cfg.sidecars[AGY_SIDECAR_KEY] && typeof cfg.sidecars[AGY_SIDECAR_KEY] === 'object'
      ? cfg.sidecars[AGY_SIDECAR_KEY]
      : {};
    cfg.sidecars[AGY_SIDECAR_KEY] = { ...prev, enabled: true };
  } else {
    delete cfg.sidecars[AGY_SIDECAR_KEY];
  }
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return { updated: true, enabled: enable, configPath };
}

export function installAgySide(opts) {
  const srcDir = join(REPO_ROOT, 'antigravity-plugin');
  const targetDir = join(opts.agyPluginsDir, AGY_PLUGIN_NAME);
  const serverScript = join(targetDir, 'scripts', 'mcp-server.mjs').replace(/\\/g, '/');

  const env = {};
  if (opts.preset) env.DSH_REVIEW_PRESET = opts.preset;
  if (opts.provider) env.DSH_REVIEW_PROVIDER = opts.provider;
  if (opts.model) env.DSH_REVIEW_MODEL = opts.model;
  if (opts.reasoning) env.DSH_REVIEW_REASONING = opts.reasoning;

  if (opts.dryRun) {
    return { dryRun: true, targetDir, serverScript, env, agyConfig: opts.agyConfig };
  }

  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  cpSync(srcDir, targetDir, { recursive: true });

  const mcpConfig = {
    mcpServers: {
      'dsh-code-review': {
        command: 'node',
        args: [serverScript],
        env,
      },
    },
  };
  writeFileSync(join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');

  const sidecarConfig = updateAgySidecarConfig(opts.agyConfig, true);
  return { installed: true, targetDir, serverScript, env, sidecarConfig };
}

export function uninstallAgySide(opts) {
  const targetDir = join(opts.agyPluginsDir, AGY_PLUGIN_NAME);
  if (opts.dryRun) return { dryRun: true, targetDir, agyConfig: opts.agyConfig };
  rmSync(targetDir, { recursive: true, force: true });
  const sidecarConfig = updateAgySidecarConfig(opts.agyConfig, false);
  return { uninstalled: true, targetDir, sidecarConfig };
}

export function runInstaller(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    return {
      help: true,
      usage:
        'node ./scripts/install.mjs [--dsh-home <dir>] [--dsh-profile desktop] [--agy-plugins-dir <dir>] [--agy-config <path>] [--preset deep-ptc] [--provider <p>] [--model <m>] [--reasoning xhigh] [--dsh-only] [--agy-only] [--uninstall] [--dry-run]',
    };
  }

  const doDsh = !opts.agyOnly;
  const doAgy = !opts.dshOnly;
  const result = { action: opts.uninstall ? 'uninstall' : 'install' };

  if (opts.uninstall) {
    if (doDsh) result.dsh = uninstallDshSide(opts);
    if (doAgy) result.antigravity = uninstallAgySide(opts);
  } else {
    if (doDsh) result.dsh = installDshSide(opts);
    if (doAgy) result.antigravity = installAgySide(opts);
  }
  return result;
}

function normalizeEntryPath(targetPath) {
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
  normalizeEntryPath(fileURLToPath(import.meta.url)) === normalizeEntryPath(process.argv[1]);

if (isEntrypoint) {
  const out = runInstaller(process.argv.slice(2));
  console.log(JSON.stringify(out, null, 2));
  if (!out.help && out.action === 'install') {
    console.log('\nNext steps:');
    if (out.dsh) {
      console.log('1. Reload or restart DeepSeek Harness Desktop so antigravity-dsh-bridge starts.');
    }
    if (out.antigravity) {
      console.log('2. Start a new Antigravity conversation and optionally run dsh_health to verify connectivity.');
    }
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInstaller } from '../scripts/install.mjs';

test('installer sets up both DSH and Antigravity sides idempotently and uninstalls cleanly', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'agy-dsh-install-'));
  const dshHome = join(tempRoot, '.dsh');
  const desktopDir = join(dshHome, 'profiles', 'desktop');
  const agyPluginsDir = join(tempRoot, 'agy-plugins');
  mkdirSync(desktopDir, { recursive: true });
  mkdirSync(agyPluginsDir, { recursive: true });

  const initialPkg = {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {
      dshmarket: '1.0.0',
    },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', 'dshmarket'],
      },
    },
  };
  writeFileSync(join(desktopDir, 'package.json'), JSON.stringify(initialPkg, null, 2), 'utf8');

  try {
    const res1 = runInstaller([
      '--dsh-home',
      dshHome,
      '--agy-plugins-dir',
      agyPluginsDir,
      '--preset',
      'deep-ptc',
      '--provider',
      'my-provider',
      '--model',
      'my-model',
      '--reasoning',
      'xhigh',
    ]);
    assert.equal(res1.dsh.installed, true);
    assert.equal(res1.antigravity.installed, true);

    assert.equal(existsSync(join(desktopDir, 'local-plugins', 'antigravity-dsh-bridge', 'index.mjs')), true);
    assert.equal(existsSync(join(desktopDir, 'node_modules', 'antigravity-dsh-bridge', 'index.mjs')), true);
    assert.equal(existsSync(join(desktopDir, 'package.json.bak-before-antigravity-dsh-bridge')), true);

    const updatedPkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
    assert.equal(updatedPkg.dependencies['antigravity-dsh-bridge'], 'link:./local-plugins/antigravity-dsh-bridge');
    assert.ok(updatedPkg.dsh.profile.bundles.includes('antigravity-dsh-bridge'));

    const agyDir = join(agyPluginsDir, 'dsh-code-review');
    assert.equal(existsSync(join(agyDir, 'plugin.json')), true);
    assert.equal(existsSync(join(agyDir, 'ui', 'settings-app.html')), true);
    assert.equal(existsSync(join(agyDir, 'rules', 'AGENTS.md')), true);
    assert.equal(existsSync(join(agyDir, 'skills', 'dsh-review', 'SKILL.md')), true);

    const mcpCfg = JSON.parse(readFileSync(join(agyDir, 'mcp_config.json'), 'utf8'));
    const srv = mcpCfg.mcpServers['dsh-code-review'];
    assert.equal(srv.command, 'node');
    assert.equal(srv.args[0], join(agyDir, 'scripts', 'mcp-server.mjs').replace(/\\/g, '/'));
    assert.deepEqual(srv.env, {
      DSH_REVIEW_PRESET: 'deep-ptc',
      DSH_REVIEW_PROVIDER: 'my-provider',
      DSH_REVIEW_MODEL: 'my-model',
      DSH_REVIEW_REASONING: 'xhigh',
    });

    // Idempotent second install does not duplicate bundle entry
    runInstaller(['--dsh-home', dshHome, '--agy-plugins-dir', agyPluginsDir]);
    const pkgAfterSecond = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
    assert.equal(
      pkgAfterSecond.dsh.profile.bundles.filter((b) => b === 'antigravity-dsh-bridge').length,
      1,
    );

    // Uninstall removes both sides cleanly
    const un = runInstaller(['--uninstall', '--dsh-home', dshHome, '--agy-plugins-dir', agyPluginsDir]);
    assert.equal(un.dsh.uninstalled, true);
    assert.equal(un.antigravity.uninstalled, true);
    assert.equal(existsSync(agyDir), false);
    assert.equal(existsSync(join(desktopDir, 'local-plugins', 'antigravity-dsh-bridge')), false);
    assert.equal(existsSync(join(desktopDir, 'node_modules', 'antigravity-dsh-bridge')), false);

    const pkgAfterUninstall = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
    assert.equal(pkgAfterUninstall.dependencies['antigravity-dsh-bridge'], undefined);
    assert.equal(pkgAfterUninstall.dsh.profile.bundles.includes('antigravity-dsh-bridge'), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
